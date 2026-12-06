// Build the "🎯 Tiru Gaya" dev harness into <dir> (beside its video.mp4 / cut_<k>.webm / prep.json / doc.json):
//   node dev/build-ref-harness.mjs <dir>        then serve <dir> (py -m http.server) and open index.html
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FONT_FACES, FONT_FILES } from "../build/page.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.resolve(process.argv[2] || ".");
const shim = (f) => path.join(root, "shim", f);
// as build/bundle.mjs: "@remotion/google-fonts/X" → the family name (the page declares the faces), the Lottie emoji override
const FAMILY = { PermanentMarker: "Permanent Marker", PatrickHand: "Patrick Hand", ArchivoBlack: "Archivo Black", Inter: "Inter", Montserrat: "Montserrat" };
const lajuShims = {
  name: "laju-shims",
  setup(b) {
    b.onResolve({ filter: /^@remotion\/google-fonts\/.+$/ }, (a) => ({ path: a.path.split("/").pop(), namespace: "gfont" }));
    b.onLoad({ filter: /.*/, namespace: "gfont" }, (a) => ({
      contents: `export const loadFont = () => ({ fontFamily: ${JSON.stringify(FAMILY[a.path] || a.path)}, waitUntilDone: () => Promise.resolve() });`,
      loader: "js",
    }));
    b.onResolve({ filter: /^\.\/emoji$/ }, (a) =>
      a.importer.replace(/\\/g, "/").includes("/motion/src/") ? { path: path.join(root, "overrides", "emoji.tsx") } : undefined);
  },
};

await build({
  entryPoints: [path.join(root, "dev", "ref-harness.js")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["chrome120"],
  outfile: path.join(out, "harness.js"),
  jsx: "transform",
  jsxFactory: "React.createElement",
  jsxFragment: "React.Fragment",
  loader: { ".tsx": "tsx", ".ts": "ts", ".json": "json" },
  nodePaths: [path.join(root, "node_modules")],
  plugins: [lajuShims],
  alias: {
    react: "preact/compat", "react-dom": "preact/compat", "react/jsx-runtime": "preact/jsx-runtime", remotion: shim("remotion.js"),
    "@remotion/transitions": shim("transitions.js"), "@remotion/noise": shim("noise.js"),
    "@remotion/rounded-text-box": shim("rounded-text-box.js"), "@remotion/lottie": shim("lottie.js"),
  },
  logLevel: "warning",
});

fs.mkdirSync(path.join(out, "fonts"), { recursive: true });
for (const f of FONT_FILES) fs.copyFileSync(path.join(root, "fonts", f), path.join(out, "fonts", f));
// the Google families HyperFrames resolves itself (page.mjs FONT_RULES)
const google = "https://fonts.googleapis.com/css2?family=Anton&family=Archivo+Black&family=Bebas+Neue&family=Inter:wght@700;800;900&family=Montserrat:wght@800;900&family=Poppins:wght@800;900&display=block";
fs.writeFileSync(path.join(out, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8" /><title>Tiru Gaya harness</title>
<link rel="stylesheet" href="${google}" />
<style>
html,body{margin:0;padding:0;background:#000}
#hf-root{position:relative;width:1080px;height:1920px;overflow:hidden;background:#000}
#hf-stage{position:absolute;inset:0}
#hf-park{position:absolute;inset:0;visibility:hidden;pointer-events:none}
.hf-parked{position:absolute;inset:0;width:100%;height:100%}
${FONT_FACES}
</style></head>
<body><div id="hf-root"><div id="hf-stage"></div><div id="hf-park"></div></div>
<script src="harness.js"></script></body></html>
`);
console.log(`harness → ${out}`);
