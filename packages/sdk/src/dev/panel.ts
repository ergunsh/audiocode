import type { ServerResponse } from "node:http";

// Same fixed response for every song. Author HTML never appears in the parent
// DOM or a navigable URL. The private port carries edits, values and appearance.
export function servePanel(response: ServerResponse) {
  response.writeHead(200, {
    "Content-Type":"text/html; charset=utf-8",
    "Cache-Control":"no-store",
    "Referrer-Policy":"no-referrer",
    "X-Content-Type-Options":"nosniff",
    "Content-Security-Policy":"sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
  });
  response.end(`<!doctype html><meta charset="utf-8"><style>
    body{margin:0;background:var(--paper);color:var(--ink);font:13px/1.5 system-ui,sans-serif;letter-spacing:-.012em}
    output{font:12px ui-monospace,monospace}
    :focus-visible{outline:2px solid var(--signal);outline-offset:3px}
  </style><body><script>
    addEventListener("message", function boot(event) {
      if (event.source !== parent || !event.ports[0] || event.data?.type !== "audiocode-panel-v1") return;
      removeEventListener("message",boot);
      function applyAppearance({scheme,palette}){
        const {style}=document.documentElement;
        style.colorScheme=scheme;
        for(const [key,value] of Object.entries(palette)) style.setProperty(key,value);
      }
      applyAppearance(event.data);
      const port=event.ports[0], listeners=new Set();
      let values=event.data.values;
      window.audiocode=Object.freeze({
        controls:event.data.controls,
        watch(callback) { listeners.add(callback); callback(values); return ()=>listeners.delete(callback); },
        set(patch) { port.postMessage({type:"change",patch}); }
      });
      port.onmessage=({data})=>{
        if(data.palette) return applyAppearance(data);
        values=data.values;
        for (const fn of listeners) fn(values);
      };
      addEventListener("pointerdown",()=>port.postMessage({type:"begin"}),true);
      for(const type of ["pointerup","pointercancel","blur"]) addEventListener(type,()=>port.postMessage({type:"end"}),true);
      document.body.innerHTML=event.data.html;
      for(const node of document.querySelectorAll("script")) {
        const inline=document.createElement("script");
        inline.textContent=node.textContent;
        node.replaceWith(inline);
      }
    });
  </script>`);
}
