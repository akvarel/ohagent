import { getEndpointAccess, isThreadEndpoint } from "@standardagents/spec";
import type { Controller, ThreadEndpointAuth, ThreadState, ThreadUser } from "@standardagents/spec";

const methods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const parameter = /^\[([a-zA-Z_][\w-]*|\*)\]$/;
const literal = /^[a-zA-Z0-9_~-][a-zA-Z0-9._~-]*$/;
const rank = (s: string) => s === "[*]" ? 0 : parameter.test(s) ? 1 : 2;
type Loader = () => Promise<unknown>;

export function endpointError(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status });
}

export function endpointCaller(caller: ThreadUser | null): ThreadUser | null {
  if (!caller) return null;
  const { id, username, role, roles, permissions, email, display_name, avatar_url } = caller;
  return { id, username, role, roles, permissions, email, display_name, avatar_url };
}

function route(packageId: string, key: string, load: Loader) {
  const segments = key.split("/");
  const last = segments.pop()!;
  const suffix = /\.([A-Za-z]+)$/.exec(last);
  const method = suffix?.[1]?.toUpperCase();
  if (method && methods.has(method)) segments.push(last.slice(0, -suffix![0].length));
  else segments.push(last);
  if (segments.at(-1) === "index") segments.pop();
  const names = new Set<string>();
  if (typeof load !== "function" || !last || segments.some((segment, i) => {
    const name = parameter.exec(segment)?.[1];
    if (!name) return !literal.test(segment);
    if (names.has(name) || name === "*" && i !== segments.length - 1) return true;
    names.add(name);
    return false;
  })) throw Error("Invalid packed endpoint key: " + key);
  let loaded: Promise<unknown> | undefined;
  return { packageId, method: method && methods.has(method) ? method : "GET", segments,
    handler: () => loaded ??= Promise.resolve().then(load).catch(err => { loaded = undefined; throw err; }),
  };
}

export function registerEndpoints(catalog: ReadonlyMap<string, { threadEndpoints?: Record<string, Loader> }>) {
  const routes = [...catalog].flatMap(([pkg, pack]) =>
    Object.entries(pack.threadEndpoints ?? {}).map(([key, load]) => route(pkg, key, load)));
  const shapes = new Set<string>();
  for (const r of routes) {
    const shape = r.method + ":" + r.segments.map(s => rank(s) === 1 ? "[]" : s).join("/");
    if (shapes.has(shape)) throw Error("Conflicting packed thread routes: " + shape);
    shapes.add(shape);
  }
  routes.sort((a, b) => {
    for (let i = 0; i < Math.min(a.segments.length, b.segments.length); i++) {
      const byKind = rank(b.segments[i]!) - rank(a.segments[i]!);
      if (byKind) return byKind;
    }
    return a.segments.length - b.segments.length;
  });
  return (method: string, input: readonly string[]) => {
    for (const r of routes) {
      if (r.method !== method) continue;
      const params: Record<string, string> = Object.create(null);
      let i = 0;
      let match = true;
      for (const segment of r.segments) {
        const name = parameter.exec(segment)?.[1];
        if (name === "*") { params[name] = input.slice(i).join("/"); i = input.length; break; }
        const value = input[i++];
        if (value === undefined || !name && value !== segment) { match = false; break; }
        if (name) params[name] = value;
      }
      if (match && i === input.length) return { ...r, params };
    }
  };
}

export function parseEndpointPath(url: URL, prefix: string) {
  if (url.pathname !== prefix && !url.pathname.startsWith(prefix + "/")) return null;
  const encoded = url.pathname.slice(prefix.length + 1).split("/");
  // A single final slash addresses the same route as no trailing slash.
  if (encoded.at(-1) === "") encoded.pop();
  if (!encoded[0]) return { error: endpointError(400, "missing_thread_id", "Thread ID is required") } as const;
  try {
    const [thread, ...path] = encoded.map(part => {
      const decoded = decodeURIComponent(part);
      if (!decoded || decoded === "." || decoded === ".." || /[/\\\u0000-\u001f\u007f]/.test(decoded)) throw Error();
      return decoded;
    });
    return { thread: thread!, path } as const;
  } catch {
    return { error: endpointError(404, "endpoint_not_found", "Thread endpoint not found") } as const;
  }
}

export async function invokeEndpoint(handler: unknown, req: Request, state: ThreadState,
  params: Record<string, string>, auth: ThreadEndpointAuth) {
  if (typeof handler !== "function") throw Error("Invalid packed thread handler");
  if (getEndpointAccess(handler) !== "public") {
    if (!auth.caller) return endpointError(401, "unauthenticated", "Authentication is required");
    if (!auth.threadAccess) return endpointError(403, "forbidden", "Thread access is denied");
  }
  if (isThreadEndpoint(handler)) {
    const response = await handler(req, state, params, auth);
    if (!(response instanceof Response)) throw Error("Thread endpoint must return a Response");
    return response;
  }
  // The packed ABI also accepts plain controllers. Never inject worker secrets.
  const result = await (handler as Controller)({ req, caller: auth.caller, params, url: new URL(req.url), env: {} });
  if (result instanceof Response) return result;
  if (result == null) return new Response(null, { status: 204 });
  if (typeof result === "string" || result instanceof ReadableStream) return new Response(result);
  return Response.json(result);
}
