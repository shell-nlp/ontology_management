"use client";

import { type User, Notice } from "@/components/workbench/shared";
import { useState } from "react";
import { GitBranch } from "lucide-react";
import { api } from "@/lib/shared/client/api-client";
import { setSessionToken } from "@/lib/shared/client/session-token";





export function Login({ onSuccess }: { onSuccess: (user: User) => Promise<void> }) {
  const [username, setUsername] = useState("admin"); const [password, setPassword] = useState(""); const [error, setError] = useState("");
  return <main className="login-screen"><form className="login-card" onSubmit={async (event) => { event.preventDefault(); try { setError(""); const data = await api<User & { token: string }>("/api/auth/login", { method: "POST", body: JSON.stringify({ username, password }) }); const { token, ...me } = data; setSessionToken(token); await onSuccess(me); } catch (reason) { setError(reason instanceof Error ? reason.message : "登录失败"); } }}><div className="login-mark"><GitBranch size={25} /></div><p>ONTOLOGY CONTROL</p><h1>登录本体平台</h1><label>账号<input value={username} onChange={(event) => setUsername(event.target.value)} type="text" autoComplete="username" required /></label><label>密码<input value={password} onChange={(event) => setPassword(event.target.value)} type="password" autoComplete="current-password" required autoFocus /></label><Notice message={error || null} error /><button className="action primary" type="submit">登录</button></form></main>;
}
