import { AgentIdentityError } from "../errors.js";
import { importIdentity } from "../import.js";

export async function run(argv: string[]): Promise<number> {
  const positional: string[] = [];
  let asId: string | undefined;
  let keepUid = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--as") {
      asId = argv[++i];
      if (asId === undefined) {
        throw new AgentIdentityError("INVALID_ARGS", "--as 需要参数");
      }
    } else if (a === "--keep-uid") {
      keepUid = true;
    } else if (a.startsWith("--")) {
      throw new AgentIdentityError("INVALID_ARGS", `未知参数: ${a}`);
    } else {
      positional.push(a);
    }
  }
  if (positional.length !== 1) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      "用法: wakefile import <dir> [--as <id>] [--keep-uid]（<dir> 可为导出包目录或其父目录）"
    );
  }

  const result = importIdentity(positional[0] as string, {
    ...(asId ? { as: asId } : {}),
    ...(keepUid ? { keepUid: true } : {}),
  });
  console.log(`已导入: ${result.identityDir}`);
  console.log(`id: ${result.id}`);
  console.log(`uid: ${result.uid}`);
  if (result.trustedProvidersForced) {
    console.log("provider 已强制 trusted:false");
  }
  return 0;
}
