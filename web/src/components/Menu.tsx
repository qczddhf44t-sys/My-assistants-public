import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
export interface MenuItem { label: string; onSelect: () => void; danger?: boolean; hint?: string }
/** Portal menus stay inside the visible viewport even in a narrow chat column. */
export function Menu({ items, onClose, align = 'left', placement = 'below', children }: { items: MenuItem[]; onClose: () => void; align?: 'left' | 'right' | 'center'; placement?: 'below' | 'above'; children?: ReactNode }) {
  const anchor = useRef<HTMLSpanElement>(null); const ref = useRef<HTMLDivElement>(null);
  const [position,setPosition] = useState<{left:number;top:number;maxHeight:number}|null>(null);
  useLayoutEffect(() => {
    const place = () => {
      const a=anchor.current?.parentElement?.getBoundingClientRect();const menu=ref.current;if(!a||!menu)return;
      const viewport=window.visualViewport;const x=viewport?.offsetLeft??0;const y=viewport?.offsetTop??0;const w=viewport?.width??innerWidth;const h=viewport?.height??innerHeight;
      const r=menu.getBoundingClientRect();const width=Math.min(r.width,w-24);
      const left=Math.max(x+12,Math.min(align==='right'?a.right-width:align==='center'?a.left+(a.width-width)/2:a.left,x+w-width-12));
      const below=y+h-a.bottom-16;const above=a.top-y-16;const up=placement==='above'||(below<160&&above>below);
      const maxHeight=Math.max(44,Math.min(h*0.6,h-24,up?above:below));
      const top=Math.max(y+12,Math.min(up?a.top-Math.min(r.height,maxHeight)-4:a.bottom+4,y+h-56));
      setPosition({left,top,maxHeight});
    };
    place(); window.addEventListener('resize',place);window.addEventListener('scroll',place,true);
    window.visualViewport?.addEventListener('resize',place);window.visualViewport?.addEventListener('scroll',place);
    return()=>{window.removeEventListener('resize',place);window.removeEventListener('scroll',place,true);window.visualViewport?.removeEventListener('resize',place);window.visualViewport?.removeEventListener('scroll',place);};
  },[align,placement]);
  useEffect(() => {
    const down = (e: PointerEvent) => { if(ref.current&&!ref.current.contains(e.target as Node)&&!anchor.current?.parentElement?.contains(e.target as Node))onClose(); };
    const key=(e:KeyboardEvent)=>{if(e.key==='Escape'){e.stopPropagation();e.preventDefault();onClose();}};
    document.addEventListener('pointerdown',down);document.addEventListener('keydown',key,true);
    return()=>{document.removeEventListener('pointerdown',down);document.removeEventListener('keydown',key,true);};
  },[onClose]);
  return <><span ref={anchor} aria-hidden style={{display:'none'}}/>{createPortal(<div ref={ref} className={`menu menu--viewport is-${align} is-${placement}`} style={{...position,visibility:position?'visible':'hidden'}} role="menu">
    {children}{items.map(it=><button key={it.label} type="button" role="menuitem" className={`menu__item${it.danger?' is-danger':''}`} onClick={()=>{onClose();it.onSelect();}}><span>{it.label}</span>{it.hint&&<span className="menu__hint">{it.hint}</span>}</button>)}
  </div>,document.body)}</>;
}
