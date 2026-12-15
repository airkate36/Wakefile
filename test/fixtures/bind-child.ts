import { bindSession } from "../../src/session.js";

const [stateDir, sessionId, uid] = process.argv.slice(2);

try {
  const r = bindSession(stateDir!, sessionId!, uid!, "id", "digest");
  process.stdout.write(r.created ? "CREATED\n" : "EXISTS\n");
} catch (err) {
  process.stdout.write(`ERROR:${(err as { code?: string }).code}\n`);
}
