import { runKey } from './_push';
import type { Req, Res } from './_push';

export default function handler(req: Req, res: Res): void {
  runKey(req, res);
}
