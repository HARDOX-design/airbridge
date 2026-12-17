import {build} from 'vite';
import {mkdtemp, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

// Run from the checkout to build an isolated two-peer test page. Kept out of the store ZIP.
const root = dirname(fileURLToPath(import.meta.url));
const out = await mkdtemp(join(tmpdir(),'airbridge-check-'));
const result = await build({
  root, configFile:false, publicDir:false,
  build:{write:false, minify:false, rolldownOptions:{input:join(root,'check.js'),output:{format:'iife'}}},
});
const url = join(out,'check.html');
await writeFile(join(out,'check.js'),result.output[0].code);
await writeFile(url, `<!doctype html><meta charset="utf-8"><title>AirBridge transfer check</title>
<style>body{max-width:760px;margin:70px auto;font:18px/1.6 system-ui}pre{white-space:pre-wrap}</style>
<h1>AirBridge transfer check</h1><pre id="results"></pre><script src="check.js"></script>`);
console.log(pathToFileURL(url).href);
