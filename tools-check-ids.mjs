import fs from "fs";

const html = fs.readFileSync("index.html", "utf8");
const js = fs.readFileSync("js/main.js", "utf8");
const ids = [...html.matchAll(/id="([^"]+)"/g)].map((match) => match[1]);
const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
const used = [...js.matchAll(/\$\("([^"]+)"\)/g)].map((match) => match[1]);
const missing = [...new Set(used)].filter((id) => !ids.includes(id));
console.log(JSON.stringify({ duplicates, missing, idCount: ids.length, usedCount: new Set(used).size }, null, 2));
