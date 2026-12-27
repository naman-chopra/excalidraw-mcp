import { toolsListPayload, TOOL_DEFINITIONS } from '../packages/core/src/schema.ts';

const payload = toolsListPayload();
const json = JSON.stringify(payload);
const bytes = Buffer.byteLength(json, 'utf8');
const approxTokens = Math.ceil(bytes / 4);
console.log(`tools: ${TOOL_DEFINITIONS.map((t) => t.name).join(', ')}`);
for (const t of TOOL_DEFINITIONS) {
  const b = Buffer.byteLength(JSON.stringify(t), 'utf8');
  console.log(`  ${t.name}: ${b} bytes`);
}
console.log(`tools/list payload: ${bytes} bytes (~${approxTokens} tokens at 4 bytes/token; ~${Math.ceil(bytes / 3.5)} at 3.5)`);
if (bytes >= 4096) {
  console.error('FAIL: tools/list exceeds 4096 bytes');
  process.exit(1);
}
console.log('OK: under 4096 bytes');
