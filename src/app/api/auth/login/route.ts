import bcrypt from "bcryptjs";
import { NextRequest, NextResponse } from "next/server";
import { createSession, findUserByUsername } from "@/lib/platform/auth";
import { withPublic } from "@/lib/platform/route-guard";

/**
 * 登录：验密码，发一枚**平台会话 JWT**。
 *
 * 登录身份是普通**账号**（`username`）；邮箱只是个人信息，不参与登录。
 * 令牌放在响应体里（`token`），由前端自己存、自己加到 `Authorization: Bearer` 上
 * —— 2026-10-09 起不再下发 Cookie（见 `@/lib/session-token` 的说明）。
 * 所以这个接口是**公开**的：除了账号密码，没有任何前置凭据。
 */
export const POST = withPublic(async (request: NextRequest) => {
  try {
    const body = await request.json() as { username?: string; password?: string };
    if (!body.username || !body.password) return NextResponse.json({ error: "账号和密码不能为空。" }, { status: 400 });
    const user = await findUserByUsername(body.username);
    if (!user || !(await bcrypt.compare(body.password, user.password_hash))) return NextResponse.json({ error: "账号或密码不正确。" }, { status: 401 });
    return NextResponse.json({
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      email: user.email,
      roleId: user.roleId,
      roleName: user.roleName,
      /** 权限点清单：界面靠它决定哪些按钮可见 / 可点（服务端每次都另行校验，不信任前端）。 */
      permissions: user.permissions,
      /** 前端存这个（`setSessionToken`）。 */
      token: await createSession(user),
      /** 有效期秒数，与 `createSession` 里的 "8h" 对应；界面不需要倒计时，给调试的人看的。 */
      expiresInSeconds: 8 * 60 * 60,
    });
  } catch {
    return NextResponse.json({ error: "登录请求无效。" }, { status: 400 });
  }
});
