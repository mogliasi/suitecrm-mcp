      import http from "node:http";
      import crypto from "node:crypto";

      const CFG = {
        url: (process.env.SUITECRM_URL || "").trim(),
        user: process.env.SUITECRM_USERNAME || "",
        pass: process.env.SUITECRM_PASSWORD || "",
        writes: process.env.SUITECRM_ALLOW_WRITES === "true",
        token: process.env.MCP_AUTH_TOKEN || "",
        port: Number(process.env.PORT || 3101),
        maxResults: Number(process.env.SUITECRM_MAX_RESULTS || 50),
        timeoutMs: Number(process.env.SUITECRM_TIMEOUT_MS || 30000),
      };

      // ---------- SuiteCRM 7 REST v4_1 client ----------

      function endpoint() {
        let u = CFG.url;
        while (u.endsWith("/")) u = u.slice(0, -1);
        if (!u.endsWith("rest.php")) u += "/service/v4_1/rest.php";
        return u;
      }

      let sessionId = null;

      async function rawCall(method, data) {
        const body = new URLSearchParams({
          method: method,
          input_type: "JSON",
          response_type: "JSON",
          rest_data: JSON.stringify(data),
        });
        let res;
        try {
          res = await fetch(endpoint(), {
            method: "POST",
            body: body,
            signal: AbortSignal.timeout(CFG.timeoutMs),
          });
        } catch (e) {
          const c = e && e.cause ? e.cause.code || e.cause.message || String(e.cause) : e.name + ": " + e.message;
          console.log("SuiteCRM request failed: " + endpoint() + " -> " + c);
          throw new Error("Cannot reach SuiteCRM at " + endpoint() + " (" + c + ")");
        }
        const text = await res.text();
        let json;
        try {
          json = JSON.parse(text);
        } catch (e) {
          throw new Error("Non-JSON response from SuiteCRM (HTTP " + res.status + "). Check SUITECRM_URL.");
        }
        if (json && typeof json === "object" && json.name && json.number !== undefined && json.description) {
          const err = new Error("SuiteCRM: " + json.name + " - " + json.description);
          err.code = Number(json.number);
          throw err;
        }
        return json;
      }

      async function login() {
        const md5 = crypto.createHash("md5").update(CFG.pass).digest("hex");
        const r = await rawCall("login", {
          user_auth: { user_name: CFG.user, password: md5 },
          application_name: "suitecrm-mcp-local",
          name_value_list: [],
        });
        if (!r || !r.id) throw new Error("SuiteCRM login failed: no session id returned.");
        sessionId = r.id;
      }

      async function call(method, data) {
        if (!sessionId) await login();
        try {
          return await rawCall(method, Object.assign({ session: sessionId }, data));
        } catch (e) {
          if (e.code === 11) {
            sessionId = null;
            await login();
            return rawCall(method, Object.assign({ session: sessionId }, data));
          }
          throw e;
        }
      }

      function flat(entry) {
        const out = { id: entry.id, module: entry.module_name };
        const nvl = entry.name_value_list || {};
        const items = Array.isArray(nvl) ? nvl : Object.values(nvl);
        for (const f of items) {
          if (f && f.value !== "" && f.value !== null && f.value !== undefined) out[f.name] = f.value;
        }
        return out;
      }

      function checkModule(m) {
        if (typeof m !== "string" || !m || /[^A-Za-z0-9_]/.test(m)) throw new Error("Invalid module name: " + m);
        return m;
      }

      function clampLimit(n, dflt) {
        const v = Number(n) || dflt;
        return Math.min(Math.max(v, 1), CFG.maxResults);
      }

      // ---------- MCP tools ----------

      const TOOLS = [
        {
          name: "suitecrm_list_modules",
          description: "List the modules available in SuiteCRM (key and label).",
          inputSchema: { type: "object", properties: {} },
          run: async () => {
            const r = await call("get_available_modules", { filter: "all" });
            return (r.modules || []).map((m) => ({ module: m.module_key, label: m.module_label }));
          },
        },
        {
          name: "suitecrm_get_module_fields",
          description: "List the fields of a module (name, type, label, required).",
          inputSchema: {
            type: "object",
            properties: { module: { type: "string", description: "e.g. Accounts, Contacts, Leads" } },
            required: ["module"],
          },
          run: async (a) => {
            const r = await call("get_module_fields", { module_name: checkModule(a.module), fields: [] });
            return Object.values(r.module_fields || {}).map((x) => ({
              name: x.name,
              type: x.type,
              label: x.label,
              required: x.required,
            }));
          },
        },
        {
          name: "suitecrm_search",
          description:
            "Search records in a module. 'query' is a SQL WHERE clause with table-qualified columns, " +
            "e.g. accounts.name LIKE '%Acme%' or contacts.last_name = 'Rossi'. Leave empty to list records.",
          inputSchema: {
            type: "object",
            properties: {
              module: { type: "string", description: "e.g. Accounts, Contacts, Leads, Opportunities" },
              query: { type: "string" },
              fields: { type: "array", items: { type: "string" }, description: "Fields to return (default: all non-empty)" },
              order_by: { type: "string", description: "e.g. date_modified DESC" },
              limit: { type: "number", description: "Default 20, capped by SUITECRM_MAX_RESULTS" },
              offset: { type: "number" },
            },
            required: ["module"],
          },
          run: async (a) => {
            const r = await call("get_entry_list", {
              module_name: checkModule(a.module),
              query: a.query || "",
              order_by: a.order_by || "",
              offset: Number(a.offset) || 0,
              select_fields: a.fields || [],
              link_name_to_fields_array: [],
              max_results: clampLimit(a.limit, 20),
              deleted: 0,
              favorites: false,
            });
            return {
              total: r.total_count,
              returned: r.result_count,
              next_offset: r.next_offset,
              records: (r.entry_list || []).map(flat),
            };
          },
        },
        {
          name: "suitecrm_get",
          description: "Get one record by id.",
          inputSchema: {
            type: "object",
            properties: {
              module: { type: "string" },
              id: { type: "string" },
              fields: { type: "array", items: { type: "string" } },
            },
            required: ["module", "id"],
          },
          run: async (a) => {
            const r = await call("get_entry", {
              module_name: checkModule(a.module),
              id: a.id,
              select_fields: a.fields || [],
              link_name_to_fields_array: [],
              track_view: false,
            });
            return r.entry_list && r.entry_list[0] ? flat(r.entry_list[0]) : null;
          },
        },
        {
          name: "suitecrm_count",
          description: "Count records matching an optional SQL WHERE clause.",
          inputSchema: {
            type: "object",
            properties: { module: { type: "string" }, query: { type: "string" } },
            required: ["module"],
          },
          run: async (a) => {
            const r = await call("get_entries_count", { module_name: checkModule(a.module), query: a.query || "", deleted: 0 });
            return { count: r.result_count };
          },
        },
        {
          name: "suitecrm_save",
          write: true,
          description:
            "Create a record (omit id) or update one (pass id). 'fields' maps field names to values. " +
            "Only available when SUITECRM_ALLOW_WRITES=true.",
          inputSchema: {
            type: "object",
            properties: {
              module: { type: "string" },
              id: { type: "string", description: "Omit to create a new record" },
              fields: { type: "object" },
            },
            required: ["module", "fields"],
          },
          run: async (a) => {
            const nvl = Object.entries(a.fields || {}).map(([name, value]) => ({
              name: name,
              value: value === null || value === undefined ? "" : String(value),
            }));
            if (a.id) nvl.push({ name: "id", value: a.id });
            const r = await call("set_entry", { module_name: checkModule(a.module), name_value_list: nvl });
            const g = await call("get_entry", {
              module_name: a.module,
              id: r.id,
              select_fields: [],
              link_name_to_fields_array: [],
              track_view: false,
            });
            return { saved_id: r.id, record: g.entry_list && g.entry_list[0] ? flat(g.entry_list[0]) : null };
          },
        },
      ];

      function visibleTools() {
        return TOOLS.filter((t) => !t.write || CFG.writes);
      }

      // ---------- MCP JSON-RPC ----------

      const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

      async function handleRpc(msg) {
        if (!msg || !msg.method) return null;
        const hasId = msg.id !== undefined && msg.id !== null;
        try {
          let result;
          if (msg.method === "initialize") {
            const wanted = msg.params && msg.params.protocolVersion;
            result = {
              protocolVersion: VERSIONS.includes(wanted) ? wanted : VERSIONS[0],
              capabilities: { tools: {} },
              serverInfo: { name: "suitecrm7-mcp-local", version: "0.1.0" },
            };
          } else if (msg.method === "ping") {
            result = {};
          } else if (msg.method === "tools/list") {
            result = {
              tools: visibleTools().map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
            };
          } else if (msg.method === "tools/call") {
            const name = msg.params && msg.params.name;
            const tool = visibleTools().find((t) => t.name === name);
            if (!tool) throw Object.assign(new Error("Unknown tool: " + name), { rpc: -32602 });
            try {
              const out = await tool.run((msg.params && msg.params.arguments) || {});
              let text = JSON.stringify(out, null, 2);
              if (text.length > 100000) text = text.slice(0, 100000) + "\n... [truncated, use a smaller limit or fewer fields]";
              result = { content: [{ type: "text", text: text }] };
            } catch (e) {
              result = { content: [{ type: "text", text: "Error: " + e.message }], isError: true };
            }
          } else {
            if (!hasId) return null;
            throw Object.assign(new Error("Method not found: " + msg.method), { rpc: -32601 });
          }
          return hasId ? { jsonrpc: "2.0", id: msg.id, result: result } : null;
        } catch (e) {
          return hasId ? { jsonrpc: "2.0", id: msg.id, error: { code: e.rpc || -32603, message: e.message } } : null;
        }
      }

      // ---------- HTTP transports: legacy SSE (/sse + /messages) and streamable HTTP (/mcp) ----------

      const sessions = new Map();

      function readBody(req) {
        return new Promise((resolve, reject) => {
          let size = 0;
          const chunks = [];
          req.on("data", (c) => {
            size += c.length;
            if (size > 1000000) {
              reject(new Error("Body too large"));
              req.destroy();
              return;
            }
            chunks.push(c);
          });
          req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
          req.on("error", reject);
        });
      }

      function authorized(req) {
        if (!CFG.token) return true;
        return req.headers["authorization"] === "Bearer " + CFG.token;
      }

      const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");
        try {
          if (url.pathname === "/health") {
            res.writeHead(200, { "Content-Type": "text/plain" });
            res.end("ok");
            return;
          }
          if (!authorized(req)) {
            res.writeHead(401, { "Content-Type": "text/plain" });
            res.end("Unauthorized");
            return;
          }

          if (req.method === "GET" && url.pathname === "/sse") {
            res.writeHead(200, {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
            });
            const sid = crypto.randomUUID();
            sessions.set(sid, res);
            res.write("event: endpoint\ndata: /messages?sessionId=" + sid + "\n\n");
            const hb = setInterval(() => res.write(": ping\n\n"), 25000);
            req.on("close", () => {
              clearInterval(hb);
              sessions.delete(sid);
            });
            return;
          }

          if (req.method === "POST" && url.pathname === "/messages") {
            const target = sessions.get(url.searchParams.get("sessionId"));
            if (!target) {
              res.writeHead(404, { "Content-Type": "text/plain" });
              res.end("Unknown session");
              return;
            }
            const msg = JSON.parse(await readBody(req));
            res.writeHead(202, { "Content-Type": "text/plain" });
            res.end("Accepted");
            for (const m of Array.isArray(msg) ? msg : [msg]) {
              const out = await handleRpc(m);
              if (out) target.write("event: message\ndata: " + JSON.stringify(out) + "\n\n");
            }
            return;
          }

          if (req.method === "POST" && url.pathname === "/mcp") {
            const msg = JSON.parse(await readBody(req));
            const outs = [];
            for (const m of Array.isArray(msg) ? msg : [msg]) {
              const o = await handleRpc(m);
              if (o) outs.push(o);
            }
            if (outs.length === 0) {
              res.writeHead(202);
              res.end();
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(Array.isArray(msg) ? outs : outs[0]));
            return;
          }

          if (url.pathname === "/mcp") {
            res.writeHead(405, { Allow: "POST" });
            res.end();
            return;
          }

          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("Not found");
        } catch (e) {
          if (!res.headersSent) {
            res.writeHead(400, { "Content-Type": "text/plain" });
            res.end("Bad request: " + e.message);
          }
        }
      });

      server.listen(CFG.port, "0.0.0.0", () => {
        console.log("suitecrm-mcp-local listening on :" + CFG.port);
        console.log("SuiteCRM endpoint: " + endpoint());
        console.log("Writes " + (CFG.writes ? "ENABLED" : "disabled") + ", auth token " + (CFG.token ? "required" : "not set"));
        if (!CFG.url || !CFG.user || !CFG.pass) console.log("WARNING: SUITECRM_URL / SUITECRM_USERNAME / SUITECRM_PASSWORD not all set");
      });
