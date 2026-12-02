"""Small authenticated adapter over maintained X11/noVNC utilities; no host mounts or AI credentials."""
import stat
import base64, hmac, io, json, os, pathlib, re, signal, subprocess, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from PIL import Image
from wallpaper import HEIGHT, WIDTH, render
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
DEFAULT_THEME = ('My Assistants', '#000000')
# The websocket service has token authentication and no host-published port.
subprocess.Popen(['websockify', '--token-plugin', 'TokenFile', '--token-source', str(TOKEN_FILE), '6080'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
def launch_chromium(s, url, screen):
    browser_log=open('/run/assistant/browser-'+screen+'.log','ab')
    p = subprocess.Popen(['/usr/sbin/runuser','-u','desktop','--','/opt/desktop-browser',url], env=s['env'],cwd=s['workspace'],stdout=browser_log,stderr=subprocess.STDOUT,start_new_session=True)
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
def desktop_theme(args):
    name, accent = args.get('name'), args.get('accent')
    if not isinstance(name, str) or not isinstance(accent, str):
        return None
    name = ' '.join(name[:160].split())
    if not name or not re.fullmatch(r'#[0-9a-fA-F]{6}', accent):
        return None
    return name, accent

def decorate_display(s, theme):
    if s.get('theme') == theme:
        return
    # feh retains the root pixmap, so the generated image can be discarded after use.
    with tempfile.NamedTemporaryFile(suffix='.png') as wallpaper:
        render(*theme).save(wallpaper, format='PNG')
        wallpaper.flush()
        os.fchmod(wallpaper.fileno(), 0o644)
        try:
            result = subprocess.run(
                ['/usr/sbin/runuser','-u','desktop','--','feh','--no-fehbg','--bg-fill',wallpaper.name],
                env=s['env'], cwd=s['workspace'], capture_output=True, timeout=5,
            )
        except (OSError, subprocess.TimeoutExpired):
            return
        if result.returncode == 0:
            s['theme'] = theme

def _configure_browser_downloads(workspace, profile):
    downloads_dir = workspace / 'downloads'
    library_dir = workspace / 'library'
    home_downloads = pathlib.Path('/home/desktop/Downloads')
    for d in (downloads_dir, library_dir, home_downloads):
        d.mkdir(parents=True, exist_ok=True)
        os.chown(d, 1000, 1000)
    default_dir = profile / 'Default'
    default_dir.mkdir(parents=True, exist_ok=True)
    os.chown(profile, 1000, 1000)
    os.chown(default_dir, 1000, 1000)
    prefs_path = default_dir / 'Preferences'
    prefs = {}
    if prefs_path.is_file():
        try:
            prefs = json.loads(prefs_path.read_text('utf-8'))
            if not isinstance(prefs, dict):
                prefs = {}
        except Exception:
            prefs = {}
    dl = prefs.setdefault('download', {})
    if isinstance(dl, dict):
        dl['default_directory'] = str(downloads_dir)
        dl['prompt_for_download'] = False
        dl['directory_upgrade'] = True
    sf = prefs.setdefault('savefile', {})
    if isinstance(sf, dict):
        sf['default_directory'] = str(downloads_dir)
    prof = prefs.setdefault('profile', {})
    if isinstance(prof, dict):
        dcs = prof.setdefault('default_content_setting_values', {})
        if isinstance(dcs, dict):
            dcs['automatic_downloads'] = 1
    try:
        prefs_path.write_text(json.dumps(prefs), encoding='utf-8')
        os.chown(prefs_path, 1000, 1000)
    except OSError:
        pass

def ensure(screen, theme=None):
    if not re.fullmatch(r'((bot|sub)_[A-Za-z0-9_-]+|default)', screen):
        raise ValueError('Invalid desktop session')
    with LOCK:
        if screen in SESSIONS:
            session = SESSIONS[screen]
            if theme is not None:
                decorate_display(session, theme)
            return session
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
        _configure_browser_downloads(workspace, profile)
        env = {'PATH':'/usr/local/bin:/usr/bin:/bin','HOME':'/home/desktop','USER':'desktop','DISPLAY':display,'LANG':'C.UTF-8','ASSISTANT_BROWSER_PROFILE':str(profile)}
        def start(cmd):
            return subprocess.Popen(['/usr/sbin/runuser','-u','desktop','--'] + cmd, env=env, cwd=workspace, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        processes = [start(['Xvfb',display,'-screen','0',f'{WIDTH}x{HEIGHT}x24','-nolisten','tcp','-ac','-noreset'])]
        time.sleep(.5)
        subprocess.run(
            ['/usr/sbin/runuser', '-u', 'desktop', '--', 'xrdb', '-nocpp', '-merge'],
            env=env, input=b'XTerm*VT100.translations: #override \\n Ctrl Shift <Key>V: insert-selection(CLIPBOARD)\n',
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5, check=True,
        )
        processes += [start(['openbox']), start(['x11vnc','-display',display,'-rfbport',str(port),'-localhost','-nopw','-forever','-shared','-quiet'])]
        created = {'index':index,'env':env,'workspace':workspace,'processes':processes,'paste_lock':threading.Lock()}
        time.sleep(.3)
        decorate_display(created, theme or DEFAULT_THEME)
        SESSIONS[screen] = created
        TOKEN_FILE.write_text('\n'.join(f'{TOKEN}-{s}: 127.0.0.1:{5900 + v["index"]}' for s,v in SESSIONS.items()) + '\n')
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
def _valid_screen(screen):
    if not isinstance(screen, str) or not re.fullmatch(r'((bot|sub)_[A-Za-z0-9_-]+|default)', screen):
        raise ValueError('Invalid desktop session')
    return screen

def _workspace_file(workspace, rel):
    if not isinstance(rel, str) or not rel or any(part in ('', '.', '..') for part in rel.split('/')) or rel.startswith('/'):
        raise ValueError('Use a relative path within this bot workspace')
    ws = workspace.resolve()
    file = (ws / rel).resolve()
    if not file.is_relative_to(ws):
        raise ValueError('Path leaves this workspace')
    return ws, file

def _stage_file(screen, a):
    screen = _valid_screen(screen)
    workspace = pathlib.Path('/data') / screen
    workspace.mkdir(parents=True, exist_ok=True)
    os.chown(workspace, 1000, 1000)
    rel = str(a.get('name', ''))
    ws, file = _workspace_file(workspace, rel)
    content = base64.b64decode(a['base64'], validate=True)
    if len(content) > 25_000_000:
        raise ValueError('Maximum 25 MB')
    rel_parts = file.relative_to(ws).parts[:-1]
    cur = ws
    for part in rel_parts:
        cur = cur / part
        if cur.is_symlink():
            raise ValueError('Symlink directory not allowed')
        cur.mkdir(exist_ok=True)
        os.chown(cur, 1000, 1000)
    if file.is_symlink():
        raise ValueError('Symlink not allowed')
    fd, tmp_name = tempfile.mkstemp(dir=str(file.parent), prefix='.stage-')
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(content)
        os.chown(tmp_name, 1000, 1000)
        os.chmod(tmp_name, 0o644)
        os.replace(tmp_name, file)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return {'ok': True, 'path': str(file), 'relative_path': rel, 'size': len(content)}

def action(screen, name, a):
    if name == 'health':
        return {'ok':True, 'architecture':os.uname().machine, 'sessions':len(SESSIONS)}
    if name == 'stage_file':
        return _stage_file(screen, a)
    s = ensure(screen, desktop_theme(a) if name == 'ensure' else None)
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
    if name in ('read_file','read_media','write_file'):
        rel = str(a.get('name') if name == 'write_file' else a.get('path', ''))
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
        limit = 50000000 if name == 'read_media' else 5000000
        if name == 'read_media' and not file.is_file():
            home_dl = pathlib.Path('/home/desktop/Downloads').resolve()
            candidate = (home_dl / pathlib.Path(rel).name).resolve()
            if candidate.is_relative_to(home_dl) and candidate.is_file():
                file = candidate
        if not file.is_file() or file.stat().st_size > limit:
            raise ValueError(f'Select a regular file of at most {limit // 1000000} MB')
        with open(file, 'rb', opener=lambda filename, flags: os.open(filename, flags | os.O_NOFOLLOW | os.O_NONBLOCK)) as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode): raise ValueError('Select a regular file')
            content = f.read(limit + 1)
        if len(content) > limit: raise ValueError('File exceeds the size limit')
        return {'name':file.name,'base64':base64.b64encode(content).decode()}
    if name == 'paste':
        text = a.get('text')
        if not isinstance(text, str) or not text or '\0' in text or len(text.encode('utf-8')) > 65536:
            raise ValueError('Paste between 1 byte and 64 KB of plain text')
        with s['paste_lock']:
            # Keep xclip as the owner of the X11 selection until the focused app requests it.
            set_clipboard = subprocess.run(
                ['/usr/sbin/runuser', '-u', 'desktop', '--', 'xclip', '-selection', 'clipboard', '-in', '-silent'],
                env=s['env'], cwd=s['workspace'], input=text.encode('utf-8'),
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5,
            )
            if set_clipboard.returncode:
                raise ValueError('Could not set the desktop clipboard')
            shortcut = 'ctrl+shift+v' if a.get('terminal') is True else 'ctrl+v'
            if x('key', '--clearmodifiers', shortcut)['exit_code']:
                raise ValueError('Could not send the paste shortcut')
        return {'ok': True}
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
            if length > 36000000: raise ValueError('Request too large')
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
