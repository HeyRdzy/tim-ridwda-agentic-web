// Tim Ridwda browser runtime: loads the published manifest + network,
// validates the graph, and runs the front agent against a visitor-chosen
// OpenAI-compatible router (BYOK). Site actions run locally; the
// irreversible approval action always asks the human first.
const MAX_TURNS = 8;
const state = { manifest: null, network: null, agents: new Map(), history: [] };

const SITE_ACTIONS = {
  website_triage_bounty: {
    irreversible: false,
    description: "Record a structured bounty triage card on this page.",
    parameters: { type: "object", properties: {
      title: { type: "string" }, prize: { type: "string" },
      fee_kyc: { type: "string" }, verdict: { type: "string" } },
      required: ["title", "verdict"] },
    run(args) {
      const el = document.getElementById("triage-card");
      el.hidden = false;
      el.textContent = "";
      const h = document.createElement("h3"); h.textContent = args.title || "Triage";
      const p = document.createElement("p");
      p.textContent = [args.prize, args.fee_kyc, args.verdict].filter(Boolean).join(" · ");
      el.append(h, p);
      return { recorded: true, title: args.title, verdict: args.verdict };
    }
  },
  website_request_approval: {
    irreversible: true,
    description: "Ask the human to approve a spend, submit, post, or sign step. Nothing runs without approval.",
    parameters: { type: "object", properties: {
      action: { type: "string" }, detail: { type: "string" } },
      required: ["action"] },
    run(args) {
      const ok = window.confirm(
        "Approve this step?\n\n" + args.action + (args.detail ? "\n" + args.detail : "") +
        "\n\nNothing has been spent, submitted, posted, or signed yet.");
      return { approved: ok, action: args.action };
    }
  }
};

export async function loadNetwork(base = ".") {
  const manifest = await (await fetch(base + "/agent-manifest.json")).json();
  if (!Array.isArray(manifest.networks) || !manifest.networks.length)
    throw new Error("manifest has no networks");
  const entry = manifest.networks[0];
  const network = await (await fetch(base + "/" + entry.hocon)).json();
  const agents = new Map();
  for (const tool of network.tools || []) {
    if (agents.has(tool.name)) throw new Error("duplicate agent " + tool.name);
    agents.set(tool.name, tool);
  }
  if (!agents.has(entry.front_man)) throw new Error("front agent missing");
  for (const tool of network.tools || [])
    for (const ref of tool.tools || [])
      if (!agents.has(ref) && !SITE_ACTIONS[ref])
        throw new Error("unresolved tool reference " + ref);
  state.manifest = manifest; state.network = network; state.agents = agents;
  state.front = entry.front_man;
  return { manifest, network };
}

function toolSchemas(agent) {
  return (agent.tools || []).map((ref) => {
    if (SITE_ACTIONS[ref]) return { type: "function", function: {
      name: ref, description: SITE_ACTIONS[ref].description,
      parameters: SITE_ACTIONS[ref].parameters } };
    const sub = state.agents.get(ref);
    return { type: "function", function: {
      name: "agent_" + ref,
      description: sub.function?.description || ref,
      parameters: { type: "object", properties: {
        task: { type: "string" } }, required: ["task"] } } };
  });
}

async function callRouter(cfg, messages, tools) {
  const res = await fetch(cfg.baseUrl.replace(/\/$/, "") + "/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json",
               "Authorization": "Bearer " + cfg.key },
    body: JSON.stringify({ model: cfg.model, messages, tools,
                           tool_choice: "auto" })
  });
  if (!res.ok) throw new Error("router " + res.status + ": " + (await res.text()).slice(0, 200));
  return (await res.json()).choices[0].message;
}

export async function runAgent(cfg, userText, onEvent = () => {}) {
  if (!state.network) await loadNetwork();
  const front = state.agents.get(state.front);
  const messages = [
    { role: "system", content: front.instructions },
    ...state.history,
    { role: "user", content: userText }];
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const msg = await callRouter(cfg, messages, toolSchemas(front));
    messages.push(msg);
    if (!msg.tool_calls?.length) {
      state.history.push({ role: "user", content: userText },
                         { role: "assistant", content: msg.content || "" });
      return msg.content || "";
    }
    for (const call of msg.tool_calls) {
      const name = call.function.name;
      let args = {}; try { args = JSON.parse(call.function.arguments || "{}"); } catch {}
      onEvent({ type: "tool", name, args });
      let result;
      if (SITE_ACTIONS[name]) result = SITE_ACTIONS[name].run(args);
      else if (name.startsWith("agent_")) {
        const sub = state.agents.get(name.slice(6));
        const subMsg = await callRouter(cfg, [
          { role: "system", content: sub.instructions },
          { role: "user", content: args.task || userText }], toolSchemas(sub));
        result = { agent: name.slice(6), reply: subMsg.content || "" };
        onEvent({ type: "agent", name: name.slice(6), reply: result.reply });
      } else result = { error: "unknown tool " + name };
      messages.push({ role: "tool", tool_call_id: call.id,
                      content: JSON.stringify(result) });
    }
  }
  throw new Error("execution limit reached (" + MAX_TURNS + " turns)");
}
