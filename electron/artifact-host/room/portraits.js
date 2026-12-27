// Inline portraits are fixed local artwork. No product or model markup is interpreted.
function portrait(handle){
  const artwork={
    self:'<circle cx="20" cy="20" r="20" fill="#a7dfce"/><text x="20" y="26" font-size="18" text-anchor="middle" font-weight="600">我</text>',
    main:'<circle cx="20" cy="20" r="20" fill="#ffd6ba"/><path d="M4 34v-13Q2 4 20 4q18 0 16 19v11Z"/><path d="M6 40q4-12 14-12t14 12" fill="#ec855f"/><path d="M8 18q9-2 15-9l9 10q0 13-12 13T8 18" fill="#ffe5d4"/><circle cx="15" cy="21" r="1.5"/><circle cx="25" cy="21" r="1.5"/><path d="M17 26q3 3 6 0" stroke="#242426" stroke-width="1.5" fill="none"/>',
    design:'<circle cx="20" cy="20" r="20" fill="#cfc4f6"/><rect x="7" y="11" width="26" height="20" rx="9"/><path d="M4 19v5m32-5v5" stroke="#292731" stroke-width="3" stroke-linecap="round"/><path d="M15.5 19v4m9-4v4" stroke="#dbcfff" stroke-width="3.6" stroke-linecap="round"/>',
    dev:'<circle cx="20" cy="20" r="20" fill="#ffdf7e"/><path d="M6 25 16 8Q20 2 24 8l10 17q4 7-4 7H10q-8 0-4-7"/><path d="M16 20v4m8-4v4" stroke="#ffdf7e" stroke-width="3.3" stroke-linecap="round"/><path d="M30 10h6m-3-3v6" stroke="#26252a" stroke-width="1.8"/>'
  }
  const span=document.createElement('span')
  span.className='portrait'
  span.setAttribute('aria-hidden','true')
  span.innerHTML='<svg viewBox="0 0 40 40" fill="#26252a">'+(artwork[handle]||artwork.design.replace('#cfc4f6',['#bcebd9','#abd9ff','#ffc9cf'][Number(handle.split('-')[1])-1]||'#bcebd9'))+'</svg>'
  return span
}
