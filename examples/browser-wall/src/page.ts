import { Effect, Schema } from "effect";
import { height, home, pagePixelsPerTile, width } from "./BrowserWall.ts";

/** A string as a JavaScript string literal. */
const stringLiteral = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

/** The rows of maps of the test page: its header fills the first, its button the second, its list the rest. */
export const rows = { button: 1, list: 2 } as const;
const top = rows.list * pagePixelsPerTile;
const header = 56;
const gap = 12;
/** The middle of the test page's button. */
export const button = { x: width / 2, y: header + (top - header) / 2 };

// The wall's own test page: who is looking, a button that counts its clicks and changes colour, and a list of
// coloured rows to scroll. Header, button and list each have rows of maps of their own, so a click and a scroll
// change different maps. Every viewer has their own copy, so their count and scroll position are theirs alone.
const html = (viewerLiteral: string) => `<!doctype html>
<html><head><meta charset="utf-8"><title>Home</title><style>
html,body{margin:0;width:${width}px;height:${height}px;overflow:hidden;background:#0f172a;color:#e2e8f0;font:22px sans-serif}
header{height:${header}px;box-sizing:border-box;display:flex;align-items:center;padding:0 16px;background:#1e293b;font-weight:bold;font-size:28px}
.hint{margin-left:auto;font-size:18px;font-weight:normal;color:#94a3b8}
button{display:block;box-sizing:border-box;margin:${gap}px 16px;width:${width - 32}px;height:${top - header - 2 * gap}px;font:bold 30px sans-serif;border:0;border-radius:10px;background:#22c55e;color:#0f172a}
#list{height:${height - top}px;overflow-y:auto;margin:0 16px}
.row{height:40px;line-height:40px;padding:0 16px;color:#0f172a;font-weight:bold}
</style></head><body>
<header><span id="title"></span><span class="hint">left-click to click, hotbar to scroll</span></header>
<button id="button">Click me</button>
<div id="list"></div>
<script>
document.getElementById("title").textContent = "Hello " + ${viewerLiteral};
const colors = ["#22c55e", "#3b82f6", "#f59e0b", "#ef4444", "#a855f7"];
const button = document.getElementById("button");
let clicks = 0;
button.addEventListener("click", () => {
  clicks++;
  button.textContent = "Clicked " + clicks + (clicks === 1 ? " time" : " times");
  button.style.background = colors[clicks % colors.length];
});
const list = document.getElementById("list");
for (let row = 1; row <= 50; row++) {
  const item = document.createElement("div");
  item.className = "row";
  item.textContent = "Row " + row;
  // A colour of its own, so every scroll step changes the whole list.
  item.style.background = "hsl(" + row * 37 + ", 70%, 65%)";
  list.appendChild(item);
}
</script></body></html>`;

/** The URL a viewer's browser opens for `url`: the test page, as a data URL, for `home`. */
export const pageUrl = (url: string, viewer: string): Effect.Effect<string> =>
  url === home
    ? stringLiteral(viewer).pipe(
      Effect.map((literal) => `data:text/html;charset=utf-8,${encodeURIComponent(html(literal))}`),
      Effect.orDie, // every string encodes as JSON
    )
    : Effect.succeed(url);
