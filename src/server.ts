#!/usr/bin/env bun
/**
 * openmcp — Open MCP + A2A bridge for multi-agent interoperability
 *
 * Architecture:
 *   any MCP host ──stdio/MCP──→ openmcp
 *                               ├── MCP tools (17 tools)
 *                               └── A2A HTTP :4097 (Agent Card + Task API)
 *                                    ↑
 *                              Other agents / external systems
 *
 * Data flow:
 *   MCP tools  ──→ MessageStore ←── A2A HTTP endpoints
 *   opencode   ←── MessageStore ──→ other agents
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"
import { spawnSync } from "child_process"
import { readdirSync, statSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs"
import { join } from "path"
import { randomUUID } from "crypto"
import { createServer, IncomingMessage, ServerResponse } from "http"
import { EventEmitter } from "events"

// ═══════════════════════════════════════════════════════════════
//  Config
// ═══════════════════════════════════════════════════════════════

const OMP_ROOT = "D:"
const DATA = join(OMP_ROOT, "data")
const BACKUP = join(DATA, "backup")
const PROGRAM = join(OMP_ROOT, "program")
const BAT_DIR = join(BACKUP, "bat")
const PS1_DIR = join(BACKUP, "ps1")
const STUDIO = join(DATA, "studio")
const APP_DIR = join(DATA, "admin", "dev", "openmcp")
const MSG_FILE = join(APP_DIR, "messages.json")
const A2A_PORT = parseInt(process.env.A2A_PORT || "4097", 10)

if (!existsSync(APP_DIR)) mkdirSync(APP_DIR, { recursive: true })

// ═══════════════════════════════════════════════════════════════
//  MessageStore — shared bridge between MCP (internal) and A2A (external)
// ═══════════════════════════════════════════════════════════════

interface StoredMessage {
  id: string
  from: string
  to: string
  type: string
  content: string
  timestamp: string
}

interface TaskRecord {
  id: string
  type: string
  payload: any
  state: string
  result?: any
  created: string
  updated: string
}

class MessageStore extends EventEmitter {
  private messages: StoredMessage[] = []
  private tasks: Map<string, TaskRecord> = new Map()

  constructor() {
    super()
    this.load()
  }

  private load(): void {
    try {
      if (existsSync(MSG_FILE)) {
        this.messages = JSON.parse(readFileSync(MSG_FILE, "utf8"))
      }
    } catch { /* first run */ }
  }

  private save(): void {
    try {
      writeFileSync(MSG_FILE, JSON.stringify(this.messages.slice(-500), null, 2), "utf8")
    } catch { /* readonly fs */ }
  }

  push(msg: Omit<StoredMessage, "id" | "timestamp">): StoredMessage {
    const full: StoredMessage = {
      ...msg,
      id: randomUUID(),
      timestamp: new Date().toISOString(),
    }
    this.messages.push(full)
    this.save()
    this.emit("message", full)
    return full
  }

  poll(from?: string, since?: string): StoredMessage[] {
    let msgs = this.messages
    if (from) msgs = msgs.filter((m) => m.from === from)
    if (since) msgs = msgs.filter((m) => m.timestamp > since)
    return msgs
  }

  wait(timeout = 30000): Promise<StoredMessage> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), timeout)
      this.once("message", (msg: StoredMessage) => {
        clearTimeout(timer)
        resolve(msg)
      })
    })
  }

  createTask(type: string, payload: any): string {
    const id = randomUUID()
    this.tasks.set(id, {
      id,
      type,
      payload,
      state: "submitted",
      created: new Date().toISOString(),
      updated: new Date().toISOString(),
    })
    return id
  }

  getTask(id: string): TaskRecord | undefined {
    return this.tasks.get(id)
  }

  updateTask(id: string, update: Partial<TaskRecord>): TaskRecord | undefined {
    const t = this.tasks.get(id)
    if (t) {
      Object.assign(t, update, { updated: new Date().toISOString() })
      this.tasks.set(id, t)
    }
    return t
  }

  allMessages(limit = 100): StoredMessage[] {
    return this.messages.slice(-limit)
  }
}

const store = new MessageStore()

// ═══════════════════════════════════════════════════════════════
//  Helpers
// ═══════════════════════════════════════════════════════════════

function runPowershell(script: string): string {
  try {
    const r = spawnSync("powershell", ["-NoProfile", "-Command", script], {
      encoding: "utf8",
      timeout: 15000,
    })
    return (r.stdout || r.stderr || "(no output)").trim()
  } catch (e: any) {
    return `Error: ${e.message}`
  }
}

// ═══════════════════════════════════════════════════════════════
//  MCP Server — internal tools for opencode
// ═══════════════════════════════════════════════════════════════

const server = new McpServer({
  name: "openmcp",
  version: "1.0.0",
})

// ─── Original OMP tools (12) ──────────────────────────────────

server.tool(
  "omp_get_system_info",
  "Get Windows system information: OS, CPU, RAM, disk, uptime",
  {},
  async () => {
    const os = runPowershell('(Get-CimInstance Win32_OperatingSystem).Caption + " | Build: " + (Get-CimInstance Win32_OperatingSystem).BuildNumber')
    const cpu = runPowershell('(Get-CimInstance Win32_Processor).Name + " | " + (Get-CimInstance Win32_Processor).NumberOfLogicalProcessors + " logical cores"')
    const ram = runPowershell('[math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB, 1) + " GB"')
    const diskD = runPowershell('$d = Get-PSDrive D; "{0:N1} GB / {1:N1} GB ({2:P1} used)" -f ($d.Used/1GB), ($d.Used/1GB + $d.Free/1GB), ($d.Used/($d.Used+$d.Free))')
    const uptime = runPowershell('$os = Get-CimInstance Win32_OperatingSystem; $up = (Get-Date) - $os.LastBootUpTime; "{0}d {1}h {2}m" -f $up.Days, $up.Hours, $up.Minutes')
    return {
      content: [{ type: "text" as const, text: [
        `OS: ${os}`,
        `CPU: ${cpu}`,
        `RAM: ${ram}`,
        `Disk D:\\: ${diskD}`,
        `Uptime: ${uptime}`,
      ].join("\n") }],
    }
  },
)

server.tool(
  "omp_get_disk_usage",
  "Check disk usage for all drives or a specific drive",
  { drive: z.string().default("D").describe("Drive letter (e.g. D)") },
  async ({ drive }) => {
    const text = runPowershell(
      `$d = Get-PSDrive ${drive[0]}; "Drive ${drive[0]}:\\\\"; "  Total: {0:N2} GB" -f (($d.Used + $d.Free)/1GB); "  Used:  {0:N2} GB" -f ($d.Used/1GB); "  Free:  {0:N2} GB ({1:P1})" -f ($d.Free/1GB), ($d.Free/($d.Free+$d.Used))`,
    )
    return { content: [{ type: "text" as const, text }] }
  },
)

server.tool(
  "omp_reset_icon_cache",
  "Reset Windows icon and thumbnail cache (restarts explorer.exe)",
  {},
  async () => {
    const batPath = join(BAT_DIR, "重置图标缓存.bat")
    if (!existsSync(batPath)) return { content: [{ type: "text" as const, text: `Error: script not found at ${batPath}` }] }
    const r = spawnSync(batPath, [], { encoding: "utf8", timeout: 30000, shell: true })
    return { content: [{ type: "text" as const, text: `Icon cache reset completed.\n${(r.stdout || "").trim()}${(r.stderr || "").trim()}`.trim() }] }
  },
)

server.tool(
  "omp_list_programs",
  "List installed programs organized by role (coder/officer/player/tooler/temper)",
  {
    role: z.enum(["coder", "officer", "player", "tooler", "temper", ""]).optional().describe("Filter by role"),
  },
  async ({ role }) => {
    const roles = role ? [role] : ["coder", "officer", "player", "tooler", "temper"]
    const results: string[] = []
    for (const r of roles) {
      const dir = join(PROGRAM, r)
      if (!existsSync(dir)) continue
      const classes = readdirSync(dir).filter((f) => statSync(join(dir, f)).isDirectory())
      results.push(`[${r}]`)
      for (const cls of classes) {
        const clsDir = join(dir, cls)
        const items = readdirSync(clsDir).filter((f) => statSync(join(clsDir, f)).isDirectory())
        results.push(`  ${cls}/: ${items.length ? items.join(", ") : "(empty)"}`)
      }
      if (!classes.length) results.push("  (no subdirectories)")
    }
    return { content: [{ type: "text" as const, text: results.join("\n") || "(no programs found)" }] }
  },
)

server.tool(
  "omp_get_program_path",
  "Search for a program by name within a role (and optionally class)",
  {
    role: z.enum(["coder", "officer", "player", "tooler", "temper"]).describe("Role directory"),
    cls: z.string().optional().describe("Class subdirectory (ide, lang, utils, browser, etc.)"),
    name: z.string().describe("Program name or keyword to search"),
  },
  async ({ role, cls, name }) => {
    const searchDir = cls ? join(PROGRAM, role, cls) : join(PROGRAM, role)
    if (!existsSync(searchDir)) return { content: [{ type: "text" as const, text: `Error: ${searchDir} not found` }] }
    const items: string[] = []
    function search(dir: string, depth = 0) {
      if (depth > 3) return
      try {
        for (const entry of readdirSync(dir)) {
          const full = join(dir, entry)
          if (entry.toLowerCase().includes(name.toLowerCase())) items.push(full)
          if (statSync(full).isDirectory()) search(full, depth + 1)
        }
      } catch { /* permission denied */ }
    }
    search(searchDir)
    return { content: [{ type: "text" as const, text: items.length ? items.slice(0, 20).join("\n") : `No program matching "${name}" found in ${searchDir}` }] }
  },
)

server.tool(
  "omp_get_directory_map",
  "Show the OMP role-based directory taxonomy structure",
  {},
  async () => ({
    content: [{
      type: "text" as const,
      text: [
        "D:/",
        "├── program/            # READ-ONLY application binaries (by role)",
        "│   ├── coder/          # Development tools (ide, lang, utils, database)",
        "│   ├── officer/        # Communication & office (browser, connect, disk, keyboard, security)",
        "│   ├── player/         # Entertainment (gameplatform, games)",
        "│   ├── tooler/         # Utilities (assist, archive, box, downloader, studior, system)",
        "│   └── temper/         # Temporary installs",
        "├── program_x86/        # 32-bit application variants",
        "├── data/",
        "│   ├── backup/         # Offline recovery suite",
        "│   │   ├── setup/      # Installers",
        "│   │   ├── portable/   # Portable app archives",
        "│   │   ├── bat/        # Batch scripts",
        "│   │   ├── ps1/        # PowerShell scripts",
        "│   │   ├── sql/        # SQL exports",
        "│   │   ├── coder/      # Dev tool configs",
        "│   │   ├── key/        # Auth keys",
        "│   │   ├── csv/        # Exported data",
        "│   │   ├── font/       # Font files",
        "│   │   └── studio/     # Configuration docs",
        "│   ├── studio/         # Creative output (document, video, picture, music)",
        "│   ├── download/       # Download sinks (Telegram, QQ, browser)",
        "│   ├── admin/          # Dev work, contacts, favorites, saved games",
        "│   └── desktop/        # Desktop shortcut redirects",
        "├── temp/               # Ephemeral scratch space",
        "└── ProgramData/        # App runtime state",
      ].join("\n"),
    }],
  }),
)

server.tool(
  "omp_list_scripts",
  "List available PowerShell (.ps1) and batch (.bat) scripts in backup",
  {},
  async () => {
    const scripts: string[] = []
    if (existsSync(BAT_DIR)) for (const f of readdirSync(BAT_DIR)) if (f.endsWith(".bat")) scripts.push(`[bat] ${f}`)
    if (existsSync(PS1_DIR)) for (const f of readdirSync(PS1_DIR)) if (f.endsWith(".ps1")) scripts.push(`[ps1] ${f}`)
    return { content: [{ type: "text" as const, text: scripts.length ? scripts.join("\n") : "(no scripts found)" }] }
  },
)

server.tool(
  "omp_run_script",
  "Run a PowerShell or batch script from OMP backup scripts directory",
  { name: z.string().describe("Script filename (e.g. Config-ModernTerminal.ps1 or 重置图标缓存.bat)") },
  async ({ name }) => {
    let scriptPath = join(BAT_DIR, name)
    if (!existsSync(scriptPath)) scriptPath = join(PS1_DIR, name)
    if (!existsSync(scriptPath)) return { content: [{ type: "text" as const, text: `Error: script "${name}" not found in backup scripts` }] }
    let result: string
    if (name.endsWith(".bat")) {
      const r = spawnSync(scriptPath, [], { encoding: "utf8", timeout: 60000, shell: true })
      result = (r.stdout || r.stderr || "(completed)").trim()
    } else {
      const r = spawnSync("powershell", ["-NoProfile", "-File", scriptPath], { encoding: "utf8", timeout: 60000 })
      result = (r.stdout || r.stderr || "(completed)").trim()
    }
    return { content: [{ type: "text" as const, text: result }] }
  },
)

server.tool(
  "omp_search_backup",
  "Search through OMP backup directory by filename keyword",
  {
    keyword: z.string().describe("Search keyword (e.g. chrome, font, jdk)"),
    category: z.string().optional().describe("Limit to category: setup, portable, bat, ps1, coder, sql, font, csv"),
  },
  async ({ keyword, category }) => {
    const searchDir = category ? join(BACKUP, category) : BACKUP
    if (!existsSync(searchDir)) return { content: [{ type: "text" as const, text: `Error: "${category}" not found in backup` }] }
    const results: string[] = []
    function search(dir: string, depth = 0) {
      if (depth > 4) return
      try {
        for (const entry of readdirSync(dir)) {
          const full = join(dir, entry)
          if (entry.toLowerCase().includes(keyword.toLowerCase())) {
            const rel = full.slice(BACKUP.length + 1)
            const size = statSync(full).isFile() ? ` (${(statSync(full).size / 1024).toFixed(1)} KB)` : " (dir)"
            results.push(`  ${rel}${size}`)
          }
          if (statSync(full).isDirectory()) search(full, depth + 1)
        }
      } catch { /* permission denied */ }
    }
    search(searchDir)
    return { content: [{ type: "text" as const, text: results.length ? `Found ${results.length} results:\n${results.slice(0, 50).join("\n")}` : `No matches for "${keyword}" in backup` }] }
  },
)

server.tool(
  "omp_list_backup_categories",
  "List all backup categories and their item counts",
  {},
  async () => {
    if (!existsSync(BACKUP)) return { content: [{ type: "text" as const, text: "(backup directory not found)" }] }
    const cats = readdirSync(BACKUP).filter((f) => statSync(join(BACKUP, f)).isDirectory())
    const lines = cats.map((cat) => `  ${cat}/  (${readdirSync(join(BACKUP, cat)).length} items)`)
    return { content: [{ type: "text" as const, text: lines.join("\n") }] }
  },
)

server.tool(
  "omp_open_program",
  "Launch a program by its full path",
  { path: z.string().describe("Full path to the executable") },
  async ({ path: p }) => {
    if (!existsSync(p)) return { content: [{ type: "text" as const, text: `Error: ${p} not found` }] }
    spawnSync(p, [], { shell: true, stdio: "ignore" })
    return { content: [{ type: "text" as const, text: `Launched: ${p}` }] }
  },
)

server.tool(
  "omp_get_studio_structure",
  "Show the data/studio directory structure for creative output",
  {},
  async () => {
    if (!existsSync(STUDIO)) return { content: [{ type: "text" as const, text: "(studio directory not found)" }] }
    const lines = readdirSync(STUDIO).map((f) => {
      const full = join(STUDIO, f)
      if (statSync(full).isDirectory()) {
        const subs = readdirSync(full).map((s) => `    ${s}/`).join("\n")
        return `  ${f}/\n${subs}`
      }
      return `  ${f}`
    })
    return { content: [{ type: "text" as const, text: lines.join("\n") || "(empty)" }] }
  },
)

// ─── NEW: Messaging tools ────────────────────────────────────
//  These let opencode talk to OMP (and vice versa) through
//  the shared MessageStore, which is also accessible via A2A HTTP.

server.tool(
  "omp_send",
  "Send a message to the OMP message bus. Other agents (and A2A HTTP clients) can read it.",
  {
    from: z.string().default("opencode").describe("Sender identity: opencode, omp, a2a, user"),
    message: z.string().describe("Message content to send"),
    to: z.string().default("*").describe("Target recipient: opencode, a2a, user, or * (broadcast)"),
  },
  async ({ message, to, from }) => {
    const msg = store.push({ from, to, type: "text", content: message })
    return { content: [{ type: "text" as const, text: `[${msg.timestamp}] ${from} → "${to}": ${message}` }] }
  },
)

server.tool(
  "omp_recv",
  "Read messages from the OMP message bus. Optionally filter by sender or timestamp.",
  {
    from: z.string().optional().describe("Filter by sender (opencode, a2a, user)"),
    since: z.string().optional().describe("Only messages after this ISO timestamp"),
    limit: z.number().default(20).describe("Maximum number of messages to return"),
  },
  async ({ from, since, limit }) => {
    const msgs = store.poll(from, since).slice(-limit)
    if (!msgs.length) return { content: [{ type: "text" as const, text: "(no messages)" }] }
    return {
      content: [{ type: "text" as const, text: msgs.map((m) => `[${m.timestamp}] ${m.from} → ${m.to}: ${m.content}`).join("\n") }],
    }
  },
)

server.tool(
  "omp_wait",
  "Wait for the next incoming message (long-polling). Blocks until a message arrives or timeout.",
  {
    timeout: z.number().default(30000).describe("Maximum wait time in milliseconds"),
  },
  async ({ timeout }) => {
    try {
      const msg = await store.wait(timeout)
      return { content: [{ type: "text" as const, text: `[${msg.timestamp}] ${msg.from} → ${msg.to}: ${msg.content}` }] }
    } catch {
      return { content: [{ type: "text" as const, text: "(timeout — no message received)" }] }
    }
  },
)

server.tool(
  "omp_agent_info",
  "Get this agent's connection info: A2A endpoint, Agent Card URL, message stats",
  {},
  async () => ({
    content: [{
      type: "text" as const,
      text: [
        `Agent: openmcp v1.0.0`,
        `A2A Endpoint: http://127.0.0.1:${A2A_PORT}`,
        `Agent Card: http://127.0.0.1:${A2A_PORT}/agent-card`,
        `Message History: ${store.allMessages().length} messages`,
        `Role: MCP (internal) + A2A (external) bridge`,
        `Status: running`,
      ].join("\n"),
    }],
  }),
)

// ─── A2A outbound tools ────────────────────────────────────
//  These let MCP callers send messages to external A2A agents.
async function a2aClient(url: string, body: unknown): Promise<any> {
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    })
    const text = await resp.text()
    try { return JSON.parse(text) } catch { return text }
  } catch (e: any) {
    return { error: e.message }
  }
}

server.tool(
  "a2a_send",
  "Send a message to an external A2A agent (Agent-to-Agent protocol). Returns the agent's response.",
  {
    agent_url: z.string().describe("A2A endpoint URL of the target agent (e.g. http://host:4097/tasks/send)"),
    message: z.string().describe("Message content to send"),
    from: z.string().default("openmcp").describe("Sender identity"),
    session_id: z.string().optional().describe("Optional A2A session ID for continuing a conversation"),
  },
  async ({ agent_url, message, from, session_id }) => {
    const a2aReq = {
      jsonrpc: "2.0",
      id: 1,
      method: "tasks/send",
      params: {
        id: randomUUID(),
        sessionId: session_id || randomUUID(),
        message: {
          role: "user",
          parts: [{ type: "text", text: message }],
        },
      },
    }
    const result = await a2aClient(agent_url, a2aReq)
    // Also log the exchange in local message store
    store.push({ from, to: `a2a:${agent_url}`, type: "text", content: message })
    return {
      content: [{ type: "text" as const, text: typeof result === "string" ? result : JSON.stringify(result, null, 2) }],
    }
  },
)
// ═══════════════════════════════════════════════════════════════
//  A2A HTTP Server — for external agents / human clients
//  Implements Google A2A spec subset: Agent Card, Task send/get
// ═══════════════════════════════════════════════════════════════

function json(res: ServerResponse, code: number, data: unknown): void {
  res.writeHead(code, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
  })
  res.end(JSON.stringify(data, null, 2))
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let buf = ""
    req.on("data", (chunk: string) => (buf += chunk))
    req.on("end", () => resolve(buf))
  })
}

function startA2AServer(): void {
  const a2a = createServer(async (req, res) => {
    const url = req.url || "/"
    const method = req.method || "GET"

    // CORS preflight
    if (method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
      })
      return res.end()
    }

    try {
      // ── Agent Card (A2A discovery) ──
      if (url === "/agent-card" && method === "GET") {
        return json(res, 200, {
          name: "openmcp",
          description: "Oh My Pi workstation agent. Manage system info, launch programs, search backups, and exchange messages.",
          url: `http://127.0.0.1:${A2A_PORT}`,
          version: "1.0.0",
          provider: { organization: "Oh My Pi" },
          capabilities: { streaming: false, pushNotifications: false },
          defaultInputModes: ["text"],
          defaultOutputModes: ["text"],
          skills: [
            { id: "system-info", name: "System Info", description: "Get Windows OS, CPU, RAM, disk, uptime", tags: ["system", "windows"] },
            { id: "program-launch", name: "Program Launcher", description: "Find and launch installed programs", tags: ["program", "launch"] },
            { id: "file-search", name: "Backup Search", description: "Search backup files by keyword", tags: ["file", "search"] },
            { id: "message-passing", name: "Message Passing", description: "Bidirectional message exchange with opencode and other agents", tags: ["message", "a2a"] },
          ],
        })
      }

      // ── Health ──
      if (url === "/health" && method === "GET") {
        return json(res, 200, {
          status: "ok",
          uptime: process.uptime(),
          messageCount: store.allMessages().length,
          a2aPort: A2A_PORT,
        })
      }

      // ── Messages ──
      if (url === "/messages" && method === "GET") {
        const parsed = new URL(url, `http://127.0.0.1`)
        const since = parsed.searchParams.get("since") || undefined
        const msgs = store.poll(undefined, since)
        return json(res, 200, { messages: msgs.slice(-100) })
      }

      // ── A2A: tasks/send (receive a message from another agent) ──
      if (url === "/tasks/send" && method === "POST") {
        const body = JSON.parse(await readBody(req))
        const textContent =
          body.message?.parts?.[0]?.text ||
          body.content ||
          JSON.stringify(body)
        const taskId = store.createTask("message", body)
        const msg = store.push({
          from: body.from || "a2a",
          to: body.to || "*",
          type: "text",
          content: textContent,
        })
        return json(res, 200, {
          id: taskId,
          state: "completed",
          message: {
            role: "agent",
            parts: [{ type: "text", text: `[${msg.timestamp}] Acknowledged: ${textContent}` }],
          },
          artifacts: [{ type: "text", text: `message_id: ${msg.id}` }],
        })
      }

      // ── A2A: tasks/sendSubscribe (SSE streaming variant) ──
      if (url === "/tasks/sendSubscribe" && method === "POST") {
        const body = JSON.parse(await readBody(req))
        const textContent =
          body.message?.parts?.[0]?.text ||
          body.content ||
          JSON.stringify(body)
        const taskId = store.createTask("message", body)
        const msg = store.push({
          from: body.from || "a2a",
          to: body.to || "*",
          type: "text",
          content: textContent,
        })
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "Access-Control-Allow-Origin": "*",
        })
        res.write(`data: ${JSON.stringify({ type: "task", id: taskId, state: "working" })}\n\n`)
        res.write(`data: ${JSON.stringify({ type: "message", id: msg.id, from: msg.from, content: msg.content })}\n\n`)
        res.write(`data: ${JSON.stringify({ type: "task", id: taskId, state: "completed" })}\n\n`)
        return res.end()
      }

      // ── A2A: tasks/{id} (get task status) ──
      const taskGetMatch = url.match(/^\/tasks\/([a-f0-9-]+)$/)
      if (taskGetMatch && method === "GET") {
        const task = store.getTask(taskGetMatch[1])
        if (!task) return json(res, 404, { error: "Task not found" })
        return json(res, 200, task)
      }

      // ── A2A: tasks/{id}/cancel ──
      const taskCancelMatch = url.match(/^\/tasks\/([a-f0-9-]+)\/cancel$/)
      if (taskCancelMatch && method === "POST") {
        const task = store.updateTask(taskCancelMatch[1], { state: "canceled" })
        if (!task) return json(res, 404, { error: "Task not found" })
        return json(res, 200, task)
      }

      // 404 fallback
      json(res, 404, {
        error: "Not found",
        available: [
          "GET  /agent-card",
          "GET  /health",
          "GET  /messages?since=ISO_TIMESTAMP",
          "POST /tasks/send",
          "POST /tasks/sendSubscribe",
          "GET  /tasks/:id",
          "POST /tasks/:id/cancel",
        ],
      })
    } catch (e: any) {
      json(res, 500, { error: e.message })
    }
  })

  try {
    a2a.listen(A2A_PORT, () => {
      console.error(`[openmcp] A2A HTTP → http://127.0.0.1:${A2A_PORT}`)
      console.error(`[openmcp] Agent Card  → http://127.0.0.1:${A2A_PORT}/agent-card`)
      console.error(`[openmcp] MCP tools   → 17 tools ready (12 OMP + 4 messaging + 1 A2A)`)
      console.error(`[openmcp] Architecture: MCP (internal) + A2A (external) bridge`)
    })
  } catch (e: any) {
    // Port already in use - another instance is running. MCP stdio will still work.
    console.error(`[openmcp] A2A HTTP skipped (port ${A2A_PORT} in use - another instance running)`)
    console.error(`[openmcp] MCP tools   → 17 tools ready (12 OMP + 4 messaging + 1 A2A)`)
    console.error(`[openmcp] Architecture: MCP (stdio) only - A2A bridge via other instance`)
  }

  // Prevent unhandled errors from crashing the process (e.g. EADDRINUSE on listen)
  a2a.on("error", (e: any) => {
    if (e?.code === "EADDRINUSE" || e?.code === "EACCES") {
      console.error(`[openmcp] A2A port ${A2A_PORT} unavailable (${e.code}). MCP stdio will continue.`)
    } else {
      console.error(`[openmcp] A2A server error:`, e.message)
    }
  })
}
// ═══════════════════════════════════════════════════════════════
//  Start
// ═══════════════════════════════════════════════════════════════

async function main() {
  startA2AServer()
  const transport = new StdioServerTransport()
  await server.connect(transport)
}

main().catch(console.error)
