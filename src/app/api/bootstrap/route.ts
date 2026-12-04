import bcrypt from "bcryptjs";
import { NextResponse } from "next/server";
import { countUsers, insertUser } from "@/lib/platform/platform-db";
import { withPublic } from "@/lib/platform/route-guard";

export const POST = withPublic(async () => {
  try {
    if (await countUsers()) return NextResponse.json({ created: false, reason: "ALREADY_INITIALIZED" }, { status: 409 });

    const username = process.env.BOOTSTRAP_ADMIN_USERNAME?.trim().toLowerCase() ?? "";
    const password = process.env.BOOTSTRAP_ADMIN_PASSWORD;
    if (!username || !password) return NextResponse.json({ error: "BOOTSTRAP_ADMIN_USERNAME and BOOTSTRAP_ADMIN_PASSWORD are required." }, { status: 400 });

    await insertUser({ username, passwordHash: await bcrypt.hash(password, 12), roleId: "admin" });
    return NextResponse.json({ created: true });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Bootstrap failed." }, { status: 500 });
  }
});
