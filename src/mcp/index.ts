import { createMcpHandler, originValidationResponse } from "@modelcontextprotocol/server";
import type { Env } from "../types";
import { requireAuth } from "../gallery/auth";
import { buildServer } from "./server";

// Read-only MCP server over the archive, at /mcp (stateless Streamable HTTP).
//
// Auth is Cloudflare Access, exactly like the gallery: with "Managed OAuth" on,
// Access itself runs the OAuth flow MCP clients expect, and the request reaches
// us with the usual Access JWT. So there is no OAuth code here.
export async function handleMcp(request: Request, env: Env): Promise<Response> {
  const denied = await requireAuth(request, env);
  if (denied) return denied;

  const { origin, hostname } = new URL(request.url);
  // Required by the MCP spec (DNS rebinding). Non-browser clients send no
  // Origin, which passes.
  const badOrigin = originValidationResponse(request, [hostname]);
  if (badOrigin) return badOrigin;

  return createMcpHandler(() => buildServer(env, origin), {
    onerror: (e) => console.error("mcp", e),
  }).fetch(request);
}
