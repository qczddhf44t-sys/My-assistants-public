"""Small authenticated adapter over maintained X11/noVNC utilities; no host mounts or AI credentials."""
import base64, hmac, io, json, os, pathlib, re, signal, subprocess, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from PIL import Image
TOKEN = os.environ.get('DESKTOP_TOKEN', '')
if len(TOKEN) < 32:
    raise RuntimeError('DESKTOP_TOKEN must contain at least 32 characters')
SESSIONS = {}
LOCK = threading.Lock()
RUNNING = {}
REQUEST = threading.local()
TOKEN_FILE = pathlib.Path('/run/assistant/tokens')
TOKEN_FILE.write_text('')
os.chmod(TOKEN_FILE, 0o600)
START_PAGE = 'file:///opt/start.html'
CHROMIUM = ['chromium','--no-sandbox','--no-zygote','--disable-gpu','--ozone-platform=x11','--disable-dev-shm-usage','--no-first-run','--password-store=basic','--start-maximized']
# The websocket service has token authentication and no host-published port.
subprocess.Popen(['websockify', '--token-plugin', 'TokenFile', '--token-source', str(TOKEN_FILE), '6080'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
def launch_chromium(s, url, screen):
    browser_log=open('/run/assistant/browser-'+screen+'.log','ab')
    p = subprocess.Popen(['/usr/sbin/runuser','-u','desktop','--',*CHROMIUM,'--user-data-dir='+str(s['workspace'] / 'browser'),url], env=s['env'],cwd=s['workspace'],stdout=browser_log,stderr=subprocess.STDOUT,start_new_session=True)
    browser_log.close()
    s['processes'].append(p)
    return p
def chromium_visible(s):
    return execute(s,['xdotool','search','--onlyvisible','--class','chromium'],timeout=2)['exit_code'] == 0
def wait_for_chromium(s, p, seconds=8):
    deadline = time.time() + seconds
    while time.time() < deadline:
        if p.poll() not in (None, 0) and not chromium_visible(s):
            return False
        if chromium_visible(s):
            time.sleep(.5)
            return True
        time.sleep(.2)
    return chromium_visible(s)
def decorate_display(s):
    # Paint the root window after Openbox starts, so an empty session is never solid black.
    for cmd in (
        ['xsetroot','-solid','#1e293b','-cursor_name','left_ptr'],
        ['feh','--no-fehbg','--bg-fill','/opt/wallpaper.png'],
    ):
        try:
            p = subprocess.Popen(['/usr/sbin/runuser','-u','desktop','--']+cmd, env=s['env'], cwd=s['workspace'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
            p.wait(timeout=5)
        except (FileNotFoundError, subprocess.TimeoutExpired, ProcessLookupError):
            pass
def ensure(screen):
    if not re.fullmatch(r'((bot|sub)_[A-Za-z0-9_-]+|default)', screen):
        raise ValueError('Invalid desktop session')
    with LOCK:
        if screen in SESSIONS:
            return SESSIONS[screen]
        if len(SESSIONS) >= 4:
            raise ValueError('Maximum four desktops; reset an unused display first')
        index = next(i for i in range(4) if i not in [s['index'] for s in SESSIONS.values()])
        display, port = ':' + str(99 + index), 5900 + index
        workspace = pathlib.Path('/data') / screen
        workspace.mkdir(parents=True, exist_ok=True)
        os.chown(workspace, 1000, 1000)
        # An app/container restart must not retain a dead Chromium singleton lease.
        profile=workspace / 'browser'
        if profile.exists():
            for lease in profile.glob('Singleton*'):
                if lease.is_symlink() or lease.is_file(): lease.unlink(missing_ok=True)
        env = {'PATH':'/usr/local/bin:/usr/bin:/bin','HOME':'/home/desktop','USER':'desktop','DISPLAY':display,'LANG':'C.UTF-8'}
        def start(cmd):
            return subprocess.Popen(['/usr/sbin/runuser','-u','desktop','--'] + cmd, env=env, cwd=workspace, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        processes = [start(['Xvfb',display,'-screen','0','1280x800x24','-nolisten','tcp','-ac'])]
        time.sleep(.5)
        processes += [start(['openbox']), start(['x11vnc','-display',display,'-rfbport',str(port),'-localhost','-nopw','-forever','-shared','-quiet'])]
        created = {'index':index,'env':env,'workspace':workspace,'processes':processes}
        SESSIONS[screen] = created
        TOKEN_FILE.write_text('\n'.join(f'{TOKEN}-{s}: 127.0.0.1:{5900 + v["index"]}' for s,v in SESSIONS.items()) + '\n')
    time.sleep(.3)
    decorate_display(created)
    wait_for_chromium(created, launch_chromium(created, START_PAGE, screen))
    return created
def execute(s, argv, timeout=30, stdin=None):
    p = subprocess.Popen(['/usr/sbin/runuser','-u','desktop','--'] + argv, env=s['env'], cwd=s['workspace'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
    job = getattr(REQUEST, 'job', None)
    if job: RUNNING.setdefault(job, set()).add(p)
    try:
        out = p.communicate(stdin, timeout=timeout)[0]
    except subprocess.TimeoutExpired:
        os.killpg(p.pid, signal.SIGKILL)
        p.communicate()
        raise ValueError('Command timed out; process group stopped. Verify external outcomes before retrying.')
    finally:
        if job: RUNNING.get(job,set()).discard(p)
    return {'success':p.returncode == 0,'output':out.decode('utf-8','replace')[-20000:],'exit_code':p.returncode}
def action(screen, name, a):
    if name == 'health':
        return {'ok':True, 'architecture':os.uname().machine, 'sessions':len(SESSIONS)}
    s = ensure(screen)
    def x(*args): return execute(s,['xdotool', *map(str,args)])
    if name in ('ensure','reset'):
        if name == 'reset':
            for p in s['processes']:
                try: os.killpg(p.pid, signal.SIGTERM)
                except ProcessLookupError: pass
            for p in s['processes']:
                try: p.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    try: os.killpg(p.pid, signal.SIGKILL)
                    except ProcessLookupError: pass
            with LOCK: SESSIONS.pop(screen, None)
        return {'ok':True}
    if name in ('read_file','write_file'):
        rel = str(a.get('path') if name == 'read_file' else a.get('name'))
        if not rel or any(part in ('','.','..') for part in rel.split('/')) or rel.startswith('/'):
            raise ValueError('Use a relative path within this bot workspace')
        file = (s['workspace'] / rel).resolve()
        if not file.is_relative_to(s['workspace'].resolve()): raise ValueError('Path leaves this workspace')
        if name == 'write_file':
            content = base64.b64decode(a['base64'],validate=True)
            if len(content)>5000000: raise ValueError('Maximum 5 MB')
            # User transfers never silently overwrite existing files.
            with file.open('xb') as f: f.write(content)
            os.chown(file,1000,1000)
            return {'ok':True}
        if not file.is_file() or file.stat().st_size>5000000: raise ValueError('Select a regular file of at most 5 MB')
        return {'name':file.name,'base64':base64.b64encode(file.read_bytes()).decode()}
    if name == 'screenshot':
        dest = s['workspace'] / '.screen.png'
        execute(s,['scrot','-o',str(dest)])
        im = Image.open(dest).convert('RGB'); out=io.BytesIO(); im.save(out,format='JPEG',quality=75)
        return {'image':base64.b64encode(out.getvalue()).decode(),'mime_type':'image/jpeg','width':im.width,'height':im.height}
    if name == 'shell': return execute(s,['bash','--noprofile','--norc','-c',str(a['command'])], min(290,max(1,int(a.get('timeout',120)))))
    if name == 'browser':
        url = str(a['url'])
        if not url.startswith(('https://','http://')): raise ValueError('Only HTTP URLs')
        # Reuse the session profile: a second Chromium process hands the URL to the
        # already-running window (new tab) and exits 0. A fresh window is started
        # only when no instance is alive.
        p = launch_chromium(s, url, screen)
        if not wait_for_chromium(s, p):
            raise ValueError('Browser did not start' if p.poll() not in (None, 0) else 'Browser window did not become visible')
        return {'ok':True}
    if name in ('click','move','scroll'):
        x('mousemove',max(0,min(1279,int(a['x']))),max(0,min(799,int(a['y']))))
        if name == 'click': x('click','--repeat',2 if a.get('double') else 1,{'left':1,'middle':2,'right':3}.get(a.get('button'),1))
        if name == 'scroll': x('click','--repeat',min(30,max(1,int(a.get('amount',3)))),4 if a['direction']=='up' else 5)
    elif name == 'type': execute(s,['xdotool','type','--clearmodifiers','--file','-'],stdin=str(a['text'])[:30000].encode())
    elif name == 'key': x('key','--clearmodifiers',str(a['key'])[:200])
    elif name == 'drag': x('mousemove',int(a['start_x']),int(a['start_y']),'mousedown',1,'mousemove',int(a['end_x']),int(a['end_y']),'mouseup',1)
    else: raise ValueError('Unsupported action')
    return {'ok':True}
class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def do_GET(self):
        self.send_response(200 if self.path == '/health' else 404); self.end_headers(); self.wfile.write(b'OK')
    def do_POST(self):
        if self.path not in ('/action','/cancel') or not hmac.compare_digest(self.headers.get('Authorization',''), 'Bearer '+TOKEN):
            self.send_response(401); self.end_headers(); return
        try:
            length=int(self.headers.get('Content-Length',0))
            if length > 6000000: raise ValueError('Request too large')
            b=json.loads(self.rfile.read(length))
            if self.path == '/cancel':
                for p in list(RUNNING.get(b.get('jobId'),set())):
                    try: os.killpg(p.pid, signal.SIGKILL)
                    except ProcessLookupError: pass
                result={'ok':True}
            else:
                REQUEST.job=b.get('jobId'); result=action(b['screen'],b['action'],b.get('args',{}))
            status=200
        except Exception as e: result={'error':str(e)}; status=400
        data=json.dumps(result).encode(); self.send_response(status); self.send_header('Content-Type','application/json'); self.send_header('Content-Length',str(len(data))); self.end_headers(); self.wfile.write(data)
ThreadingHTTPServer(('0.0.0.0',8090),Handler).serve_forever()
