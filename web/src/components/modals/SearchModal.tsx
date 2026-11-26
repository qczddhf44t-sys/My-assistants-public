import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { displayName, useStore } from '../../store';
import { Icon } from '../Icon';
import { Modal } from './Modal';
import { api, type ConversationHit } from '../../lib/api';

export function SearchModal() {
  const bots = useStore((s) => s.bots);
  const setModal = useStore((s) => s.setModal);
  const selectBot = useStore((s) => s.selectBot);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const [hits, setHits] = useState<ConversationHit[]>([]);
  const [searching, setSearching] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setModal(null), [setModal]);

  const results = useMemo(() => {
    const ordered = [...bots].sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || b.lastActivityAt - a.lastActivityAt);
    const needle = q.trim().toLowerCase();
    if (!needle) return ordered;
    return ordered.filter((b) => `${b.name} ${b.label} ${b.description}`.toLowerCase().includes(needle));
  }, [bots, q]);

  useEffect(() => {
    const needle=q.trim(); if(needle.length<2){setHits([]);setSearching(false);return;}
    let cancelled=false;setSearching(true);const timer=setTimeout(()=>{void api.conversationSearch(needle).then((response)=>{if(!cancelled)setHits(response.results);}).catch(()=>{if(!cancelled)setHits([]);}).finally(()=>{if(!cancelled)setSearching(false);});},180);
    return()=>{cancelled=true;clearTimeout(timer);};
  },[q]);

  useEffect(() => setActive(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-idx="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const open = (id: string) => { selectBot(id); close(); };
  const total=results.length+hits.length;
  const openActive=()=>{if(active<results.length&&results[active])open(results[active].id);else if(hits[active-results.length])open(hits[active-results.length].botId);};

  return (
    <Modal onClose={close} className="search-modal" label="Search">
      <div className="search-modal__field">
        <span className="search-modal__icon"><Icon name="search" size={18} opacity={0.56} /></span>
        <input
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search Bots, chats and settings"
          aria-label="Search"
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, total - 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
            else if (e.key === 'Enter' && total) { e.preventDefault(); openActive(); }
          }}
        />
      </div>
      <div className="search-modal__results" ref={listRef} role="listbox">
        <div className="search-modal__section">Bots</div>
        {results.map((b, i) => (
          <button
            key={b.id}
            type="button"
            role="option"
            aria-selected={i === active}
            data-idx={i}
            className={`search-row${i === active ? ' is-active' : ''}`}
            onMouseMove={() => setActive(i)}
            onClick={() => open(b.id)}
          >
            <BotAvatarFor bot={b} size={28} />
            <span className="search-row__text">
              <span className="search-row__name">{displayName(b)}</span>
              <span className="search-row__sub">{b.lastPreview ?? (b.description || 'No messages yet')}</span>
            </span>
          </button>
        ))}
        {q.trim().length>=2 ? <div className="search-modal__section">Conversations{searching?' · recherche…':''}</div> : null}
        {hits.map((hit,index)=>{const i=results.length+index;const bot=bots.find((item)=>item.id===hit.botId);return <button key={`${hit.botId}-${hit.seq}`} type="button" role="option" aria-selected={i===active} data-idx={i} className={`search-row${i===active?' is-active':''}`} onMouseMove={()=>setActive(i)} onClick={()=>open(hit.botId)}>{bot?<BotAvatarFor bot={bot} size={28}/>:null}<span className="search-row__text"><span className="search-row__name">{hit.botName} · {new Date(hit.createdAt).toLocaleDateString('en-US')}</span><span className="search-row__sub">{hit.text}</span></span></button>;})}
        {!searching && total === 0 && <div className="search-modal__empty">No results for “{q}”</div>}
      </div>
    </Modal>
  );
}
