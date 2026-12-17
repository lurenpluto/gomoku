import {
  buckyos,
  namelib,
  parseSessionTokenClaims,
  RuntimeType,
  VerifyHubClient,
} from "./sdk.ts";
import {
  type Actor,
  isComputer,
  join,
  Problem,
  type Room,
  type Rooms,
  sameSecret,
} from "./game.ts";
import { Kernel } from "./kernel.ts";
import { type Chat, chatRoute, outputLimit } from "./ai.ts";
import type { Routing } from "./models.ts";
import { type AgentBridge, agentBridge } from "./agent.ts";
import build from "./sdk/gomoku-build.json" with { type: "json" };

export interface Platform {
  agents?: AgentBridge;
  owner: string;
  instance: string;
  zone: string;
  chat: Chat;
  routing?: Routing;
  listModels: () => Promise<unknown>;
  objectOrigin?: string;
  verify: (token: string, expectedInstance?: string) => Promise<boolean>;
  issue: (
    request: Record<string, unknown>,
  ) => Promise<{ url: string; invite_id: string }>;
}

export function required(name: string) {
  const value = Deno.env.get(name);
  if (!value) throw Error(`缺少 ${name}，请从 BuckyOS 启动应用`);
  return value;
}

async function login(
  hub: InstanceType<typeof VerifyHubClient>,
  jwt: string,
  target: { kind: "app"; app_instance_id: string },
) {
  if (parseSessionTokenClaims(jwt)?.iss === "verify-hub") {
    return { session_token: jwt, refresh_token: undefined };
  }
  for (let attempt = 0;; attempt++) {
    try {
      return await hub.loginByJwt({ jwt, target });
    } catch (error) {
      const { code, data } = error as {
        code?: string;
        data?: { status?: number };
      };
      if (
        attempt >= 5 ||
        !(code === "transport" ||
          (code === "http_error" &&
            [502, 503, 504].includes(data?.status ?? 0)))
      ) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
    }
  }
}

export async function connect() {
  const app = required("BUCKYOS_APP_ID"),
    owner = required("BUCKYOS_OWNER_USER_ID");
  const instance = required("BUCKYOS_APP_INSTANCE_ID");
  if (instance !== app + "@" + owner) throw Error("应用实例不匹配");
  const jwt = required("BUCKYOS_APP_TOKEN");
  const zone = Deno.env.get("BUCKYOS_ZONE_HOST") ||
    namelib.parseDidDoc(
      JSON.parse(required("BUCKYOS_ZONE_CONFIG")).zone_document,
    ).doc.hostname;
  if (typeof zone !== "string" || !zone) throw Error("缺少 Zone 域名");
  const target = { kind: "app", app_instance_id: instance } as const;
  const gateway = Deno.env.get("BUCKYOS_HOST_GATEWAY") ||
    "host.docker.internal";
  const hub = new VerifyHubClient(
    new buckyos.kRPCClient(
      `http://${gateway}:3180/kapi/verify-hub`,
      null,
      null,
      {
        fetcher: (input, init) =>
          fetch(input, { ...init, signal: AbortSignal.timeout(5000) }),
      },
    ),
  );
  const pair = await login(hub, jwt, target);
  await buckyos.initBuckyOS(app, {
    appId: app,
    ownerUserId: owner,
    runtimeType: RuntimeType.AppService,
    zoneHost: zone,
    defaultProtocol: "https://",
    sessionToken: pair.session_token,
    refreshToken: pair.refresh_token,
  });
  await buckyos.login();
  const platform: Platform = {
    agents: agentBridge(app, owner),
    owner,
    instance,
    zone,
    objectOrigin: "https://" + build.name + "." + zone,
    listModels: () => buckyos.getAiccClient().listModels({ view: "use" }),
    routing: {
      list: () => buckyos.getAiccClient().listRoutingGroups(),
      async resolve(group, tools) {
        const result = await buckyos.getAiccClient().routeResolve({
          api_type: "llm",
          ...chatRoute,
          ...(tools && { requirements: { ...chatRoute.requirements, tool_call: true } }),
          route_group: group,
          estimated_output_tokens: outputLimit,
        });
        return result.selected_exact_model;
      },
    },
    chat: (request) =>
      "exact_model" in request
        ? buckyos.getAiccClient().chatCompletionsCreate(request)
        : buckyos.getAiccClient().helperLlmChat(request),
    verify: (token, expectedInstance = instance) =>
      buckyos.getServiceRpcClient("verify-hub").call("verify_token", {
        session_token: token,
        expected_target: { kind: "app", app_instance_id: expectedInstance },
      }),
    issue: (request) =>
      buckyos.getServiceRpcClient("control-panel").call(
        "resource.share.issue",
        request,
      ),
  };
  const api = buckyos.getZoneServiceURL("kevent").replace(/\/kevent\/?$/, "");
  const kernel = new Kernel(
    app,
    owner,
    api,
    async () => (await buckyos.getAccountInfo())?.session_token,
  );
  return { platform, kernel };
}

export async function actor(req: Request, platform: Platform): Promise<Actor> {
  const token =
    req.headers.get("authorization")?.match(/^Bearer ([^ ]+)$/i)?.[1] ??
      req.headers.get("cookie")?.match(
        /(?:^|;\s*)buckyos_session_token=([^;]+)/,
      )?.[1];
  const invalid = new Problem(401, "请重新登录 BuckyOS");
  if (!token) throw invalid;
  let verified;
  try {
    verified = await platform.verify(token);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "transport" || code === "http_error") {
      throw new Problem(503, "Verify Hub 暂时不可用");
    }
    throw invalid;
  }
  const claims = verified === true ? parseSessionTokenClaims(token) : null;
  if (
    !claims || claims.principal_kind !== "user" || !claims.sub ||
    typeof claims.exp !== "number" || !Number.isFinite(claims.exp) ||
    claims.exp * 1000 <= Date.now()
  ) throw invalid;
  if (
    typeof claims.resource_share === "string" &&
    typeof claims.resource_share_did === "string"
  ) {
    return {
      id: claims.resource_share_did,
      owner: false,
      share: claims.resource_share,
      expires: claims.exp * 1000,
    };
  }
  if (
    claims.sub !== platform.owner || claims.restricted === true ||
    claims.external === true || claims.resource_share
  ) {
    throw new Problem(403, "请使用安装账号，或打开好友发来的邀请");
  }
  return { id: claims.sub, owner: true, expires: claims.exp * 1000 };
}

const didChallengePrefix = "challenge-did-";

function didChallenge(room: Room) {
  const did = room.agent?.challenge?.did;
  return !!did && /^did:bns:[a-z0-9-]+$/.test(did);
}

export async function invite(
  platform: Platform,
  rooms: Rooms,
  room: Room,
  did: string,
) {
  if (did && !/^did:[a-z0-9]+:[^\s*\/#?%]{1,240}$/.test(did)) {
    throw new Problem(400, "请输入有效的好友 DID");
  }
  if (room.agent && (!did || room.agent.challenge?.did !== did)) {
    throw new Problem(400, "挑战局需要指定好友 DID");
  }
  rooms.put(room);
  try {
    const res = await platform.issue({
      resource_id: didChallenge(room) ? didChallengePrefix + room.id : room.id,
      request_id: room.id,
      callback_secret: room.secret,
      audience: did ? { kind: "directed", did } : { kind: "open" },
      return_path: "/room/" + room.id,
    });
    const current = rooms.get(room.id);
    if (
      current.winner || !res.invite_id || current.share !== res.invite_id ||
      new URL(res.url).protocol !== "https:"
    ) throw Error();
    current.invitation = res.url;
    rooms.put(current);
    return current;
  } catch {
    if (room.agent?.challenge) {
      room.winner = "ended";
      rooms.save(room);
    }
    throw new Problem(
      502,
      `签发失败，请检查${
        did ? "定向分享权限和好友 DID" : "开放分享权限"
      }及应用 HTTPS 回调`,
    );
  }
}

export function callback(
  platform: Platform,
  rooms: Rooms,
  body: Record<string, unknown>,
  changed: (room: Room) => void,
) {
  const denied = new Problem(403, "邀请无效或已被接受");
  const {
    operation,
    resource_id,
    invite_id: invite,
    callback_secret,
    did,
  } = body;
  if (
    typeof resource_id !== "string" || typeof invite !== "string" ||
    !invite.startsWith("inv-")
  ) throw denied;
  const didOnly = resource_id.startsWith(didChallengePrefix);
  const room = rooms.get(didOnly ? resource_id.slice(didChallengePrefix.length) : resource_id);
  if (
    (didOnly && !didChallenge(room)) ||
    (room.winner === "ended" && operation !== "resume") ||
    (room.agent && !room.agent.challenge) || isComputer(room) ||
    !sameSecret(room.secret, callback_secret) ||
    (room.share && room.share !== invite)
  ) throw denied;
  if (operation === "inspect") {
    if (!room.share) {
      room.share = invite;
      rooms.put(room);
    }
    return {
      ok: true,
      sharer: platform.owner,
      title: room.agent?.challenge ? "松间五子棋 · 执黑挑战好友的 Agent" : "松间五子棋 · 双人对局",
      operations: ["read", "play"],
      expires_at: Math.floor(room.expires / 1000),
      methods: { did_login: true, oauth: !didOnly, password: !didOnly },
    };
  }
  if (
    !room.share || typeof did !== "string" || !did.startsWith("did:") ||
    did.length > 256
  ) throw denied;
  if (room.agent?.challenge && (did !== room.agent.challenge.did ||
    (!room.invitation && operation !== "resume"))) throw denied;
  if (operation === "resume") return { ok: room.guest === did };
  if (room.guest && room.guest !== did) throw denied;
  if (operation === "prepare") {
    if (!room.guest && !room.pending.includes(did)) {
      room.pending.push(did);
      room.pending = room.pending.slice(-16);
      rooms.put(room);
    }
  } else if (operation === "commit") {
    if (room.guest !== did && !room.pending.includes(did)) throw denied;
    if (join(room, did)) {
      rooms.put(room);
      changed(room);
    }
  } else throw denied;
  return { ok: true };
}
