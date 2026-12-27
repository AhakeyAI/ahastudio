// What a widget looks like before its author styles anything: plain HTML elements drawn like the app's own controls, and
// a small set of `aha-` classes the guide in widget-mcp.ts teaches.
//
// Every rule sits in `:where()`, so it has no specificity: any selector of the author's wins, whatever its order. Two
// things are left out on purpose. Radios and checkboxes keep their native look, since `appearance: none` would turn them
// into boxes under a common `input { padding; border }`. SVG elements get no `fill`, since even a rule without
// specificity beats a `fill="…"` attribute; they inherit the text colour from the body instead. The `hidden` rule stays
// last: any `display` above it would otherwise show an element its author hid.

const BUTTON = "button,input[type='button'],input[type='submit'],input[type='reset']";
const FIELD = "input:not([type='radio'],[type='checkbox'],[type='range'],[type='color'],[type='file'],[type='button'],[type='submit'],[type='reset'],[type='image'],[type='hidden']),select,textarea";
const PRIMARY = "button.aha-primary,button[type='submit'],input[type='submit']";

const css = `
*,*::before,*::after{box-sizing:border-box}
:where(html){height:auto;color:var(--aha-text);font:14px/1.6 var(--aha-font,system-ui,sans-serif);-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%}
:where(body){margin:0;padding:6px 16px 16px;fill:currentColor;overflow-wrap:break-word}
::selection{background:var(--aha-accent-soft)}
::-webkit-scrollbar{width:10px;height:10px}
::-webkit-scrollbar-track,::-webkit-scrollbar-corner{background:transparent}
::-webkit-scrollbar-thumb{border:3px solid transparent;border-radius:999px;background:var(--aha-border-strong) padding-box}

:where(h1,h2,h3,h4){margin:0 0 8px;color:var(--aha-strong);font-weight:600;line-height:1.4;text-wrap:balance}
:where(h1){font-size:17px}
:where(h2){font-size:15px}
:where(h3,h4){font-size:13px}
:where(p,ul,ol,dl,pre,figure,blockquote,form){margin:0 0 12px}
:where(ul,ol){padding-left:20px}
:where(b,strong){color:var(--aha-strong);font-weight:600}
:where(small,figcaption){color:var(--aha-muted);font-size:12px;line-height:1.5}
:where(a){color:var(--aha-link);text-underline-offset:2px}
:where(hr){height:1px;margin:16px 0;border:0;background:var(--aha-border)}
:where(code,kbd,pre,samp){font-family:var(--aha-mono);font-size:12px}
:where(code,kbd){padding:1px 5px;border-radius:4px;background:var(--aha-surface-2)}
:where(pre){padding:10px 12px;overflow:auto;border-radius:8px;background:var(--aha-surface-2)}
:where(pre code){padding:0;background:none}
:where(img,svg,canvas,video){max-width:100%}
:where(summary){cursor:pointer;color:var(--aha-strong);font-weight:500}

:where(${BUTTON}){min-height:32px;padding:6px 12px;border:1px solid var(--aha-border);border-radius:8px;background:var(--aha-surface);color:var(--aha-strong);font:500 13px/18px var(--aha-font,system-ui,sans-serif);box-shadow:0 1px 2px rgb(0 0 0/.05);cursor:pointer;user-select:none;transition:background-color .1s,border-color .1s,box-shadow .1s,transform .1s}
:where(${BUTTON}):where(:hover){border-color:var(--aha-border-strong);background:var(--aha-surface-2)}
:where(${PRIMARY}){border-color:transparent;background:var(--aha-accent);color:var(--aha-accent-text);box-shadow:inset 0 1px 0 rgb(255 255 255/.2),0 1px 2px rgb(0 0 0/.12)}
:where(${PRIMARY}):where(:hover){border-color:transparent;background:color-mix(in srgb,var(--aha-accent) 88%,var(--aha-strong))}
:where(${BUTTON}):where(:active){transform:scale(.97)}
:where(${BUTTON}):where(:disabled){border-color:transparent;background:var(--aha-hover);color:var(--aha-faint);box-shadow:none;transform:none;cursor:default}

:where(${FIELD}){min-height:32px;max-width:100%;padding:6px 10px;border:1px solid var(--aha-border);border-radius:8px;outline:0;background:var(--aha-surface);color:var(--aha-text);font:13px/18px var(--aha-font,system-ui,sans-serif);transition:border-color .1s,box-shadow .18s}
:where(textarea){width:100%;min-height:76px;resize:vertical}
:where(${FIELD}):where(:hover){border-color:var(--aha-border-strong)}
:where(${FIELD}):where(:focus-visible){border-color:var(--aha-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--aha-accent) 18%,transparent)}
:where(${FIELD}):where(:disabled){opacity:.55}
::placeholder{color:var(--aha-faint)}
:where(input[type='radio'],input[type='checkbox']){width:15px;height:15px;margin:0;flex:none;vertical-align:-2px}
:where(input,progress,meter){accent-color:var(--aha-accent)}
:where(input[type='range']){margin:0;vertical-align:middle}
:where(fieldset){min-width:0;margin:0 0 14px;padding:0;border:0}
:where(legend){margin-bottom:8px;padding:0;color:var(--aha-strong);font-weight:600}
:where(output){font-variant-numeric:tabular-nums}
:where(a,summary,label,[tabindex],${BUTTON}):where(:focus-visible){outline:2px solid color-mix(in srgb,var(--aha-accent) 70%,transparent);outline-offset:2px}

:where(table){width:100%;border-collapse:collapse;font-size:13px}
:where(caption){margin-bottom:8px;color:var(--aha-muted);font-size:12px;text-align:left}
:where(th,td){padding:9px 12px;text-align:left;font-variant-numeric:tabular-nums}
:where(thead th){color:var(--aha-muted);font-size:12px;font-weight:500;white-space:nowrap}
:where(tbody th){color:var(--aha-strong);font-weight:500}
:where(tbody tr){border-top:1px solid var(--aha-border)}
:where(tbody tr:has(input[type='radio']:checked)){background:color-mix(in srgb,var(--aha-accent) 7%,transparent)}

:where(.aha-stack){display:grid;grid-template-columns:minmax(0,1fr);gap:14px}
:where(.aha-row){display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px}
:where(.aha-grid){display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,var(--min,180px)),1fr));gap:10px}
:where(.aha-stack,.aha-row,.aha-grid,.aha-card,.aha-options label)>:where(h1,h2,h3,h4,p,ul,ol,dl,pre,figure,fieldset,form):where(:last-child,.aha-stack>*,.aha-row>*,.aha-grid>*){margin-bottom:0}
:where(.aha-card){min-width:0;padding:14px;border:1px solid var(--aha-border);border-radius:10px}
:where(.aha-table){overflow:auto;border:1px solid var(--aha-border);border-radius:10px}
:where(.aha-table thead){background:var(--aha-surface-2)}

:where(.aha-stat){display:grid;gap:2px;align-content:start}
:where(.aha-stat b){font-size:22px;font-weight:600;line-height:1.25;letter-spacing:-.01em;font-variant-numeric:tabular-nums}

:where(.aha-tag){display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;background:var(--aha-hover);color:var(--aha-text);font-size:12px;font-weight:500;line-height:18px;white-space:nowrap}
:where(.aha-tag.is-accent){background:var(--aha-accent-soft);color:var(--aha-link)}
:where(.aha-tag.is-good){background:var(--aha-success-soft);color:var(--aha-success)}
:where(.aha-tag.is-warn){background:var(--aha-warning-soft);color:var(--aha-warning)}
:where(.aha-tag.is-bad){background:var(--aha-danger-soft);color:var(--aha-danger)}

:where(.aha-bar){display:block;height:6px;overflow:hidden;border-radius:999px;background:var(--aha-hover)}
:where(.aha-bar)::before{content:'';display:block;height:100%;border-radius:999px;background:var(--color,var(--aha-accent));transform:translateX(calc(var(--value,0)*1% - 100%));transition:transform .24s cubic-bezier(.16,1,.3,1)}
:where(.aha-key){display:inline-flex;align-items:center;gap:6px;color:var(--aha-muted);font-size:12px}
:where(.aha-key)::before{content:'';width:8px;height:8px;border-radius:3px;background:var(--color,var(--aha-accent))}

:where(.aha-options){display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,var(--min,220px)),1fr));gap:8px}
:where(.aha-options label){display:flex;align-items:flex-start;gap:10px;min-width:0;padding:11px 12px;border:1px solid var(--aha-border);border-radius:10px;cursor:pointer;transition:background-color .1s,border-color .1s}
:where(.aha-options label:hover){border-color:var(--aha-border-strong)}
:where(.aha-options label:has(:checked)){border-color:var(--aha-accent);background:color-mix(in srgb,var(--aha-accent) 7%,transparent)}
:where(.aha-options label:has(:focus-visible)){outline:2px solid color-mix(in srgb,var(--aha-accent) 70%,transparent);outline-offset:2px}
:where(.aha-options input){margin-top:4px}
:where(.aha-options input[type='radio']){appearance:none;border:1.5px solid var(--aha-border-strong);border-radius:50%;outline:0;transition:border-width .1s,border-color .1s}
:where(.aha-options input[type='radio']:checked){border:4.5px solid var(--aha-accent)}
:where(.aha-options b){font-weight:500}
:where(.aha-options small){display:block}

:where(.aha-segmented){display:inline-flex;gap:2px;padding:2px;border-radius:8px;background:var(--aha-hover)}
:where(.aha-segmented label){position:relative;padding:4px 12px;border-radius:6px;color:var(--aha-muted);font-size:13px;font-weight:500;line-height:18px;white-space:nowrap;cursor:pointer;transition:background-color .1s,color .1s}
:where(.aha-segmented label:hover){color:var(--aha-strong)}
:where(.aha-segmented label:has(:checked)){background:var(--aha-surface);color:var(--aha-strong);box-shadow:0 1px 2px rgb(0 0 0/.12)}
:where(.aha-segmented label:has(:focus-visible)){outline:2px solid color-mix(in srgb,var(--aha-accent) 70%,transparent)}
:where(.aha-segmented input){position:absolute;inset:0;width:100%;height:100%;opacity:0;cursor:pointer}
:where(html[data-theme='dark'] .aha-segmented label:has(:checked)){background:var(--aha-border-strong)}

:where(body>:last-child,body>:has(+script:last-child)){margin-bottom:0}
:where([hidden]){display:none}

@media (prefers-reduced-motion:reduce){*,*::before,*::after{transition-duration:.01ms!important;animation-duration:.01ms!important;animation-iteration-count:1!important}}
`;

export const WIDGET_BASE_STYLE = `<style>${css}</style>`;
