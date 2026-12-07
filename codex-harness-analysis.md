# Codex Harness Architecture Analysis & Blueprint for Autonomous Audio/Event Agent

This document is a historical research snapshot and proposal, not a statement of current Agrippa implementation or current upstream project status.

## Part 1: Codex Codebase — What's Open Source vs. Product Layers

### Confirmed: Fully Open Source (Apache-2.0)
- **Repo:** [github.com/openai/codex](https://github.com/openai/codex) — 103k+ stars
- **Language:** Primarily Rust (rewritten from original TypeScript)
- **What's open:**
  - The entire CLI harness (`codex-rs/`) — agent loop, tool system, sandbox, hooks, config, TUI
  - The tool orchestrator (approval → sandbox → retry pipeline)
  - The sandboxing system (macOS Seatbelt, Linux Landlock/bubblewrap, Windows restricted tokens)
  - The hooks/event system (11 hook events: PreToolUse, PostToolUse, SessionStart, etc.)
  - The exec policy engine (rule-based command approval/denial)
  - The model provider abstraction (including Ollama and LMStudio local model adapters)
  - The plugin system and skills framework
  - The multi-agent / sub-agent delegation system (thread spawning, agent graph store)
  - The guardian review system (policy.md for risk taxonomy)
  - The config system (TOML-based with schema validation)
  - The MCP (Model Context Protocol) integration
  - The app-server protocol (for IDE/editor integration)

### NOT Open Source / Hosted Product Layers
- **Codex Web** (chatgpt.com/codex) — the cloud-based coding agent, separate product
- **Backend inference APIs** — the model serving infrastructure (GPT-5.x, etc.)
- **Authentication/identity** — ChatGPT account system, org-level policies
- **Cloud task scheduling** — `cloud-tasks-client` references a hosted task queue
- **Rollout/telemetry backend** — analytics collection infrastructure
- The hosted agent-graph-store backend (local SQLite version is open, cloud sync is not)

---

## Part 2: Codex Harness Architecture — Separated into Layers

### Layer A: REUSABLE ENGINEERING MECHANISMS (the "harness")

These are the patterns you should steal directly. They are provider-agnostic, policy-agnostic infrastructure.

#### 1. Agent Loop / Turn System (`core/src/session/turn.rs`, `session.rs`)
- **Pattern:** Each user input creates a "turn" which drives an LLM → tool-call → observe → loop
- The turn runs until the model produces a final text response (no more tool calls)
- Context is built incrementally — never rewritten, never unbounded
- Token budget management via `token_budget.rs`, `compact.rs`
- **Takeaway:** Your audio agent needs an identical event→turn→observe loop

#### 2. Tool Router + Orchestrator (`core/src/tools/router.rs`, `orchestrator.rs`)
- **ToolRouter:** Maintains a registry of available tools, selects which tools the model can see, dispatches calls
- **ToolOrchestrator:** The approval → sandbox → attempt → retry pipeline for every tool invocation
- Tools are registered via `ToolRegistry` with typed specs (`ToolSpec`)
- Tools declare whether they support parallel invocation
- **Takeaway:** Your "mini local model" tasks are just tools in this registry. The router decides which model (big vs. small) handles each tool call based on complexity.

#### 3. Sandbox System (`sandboxing/`)
- Multi-platform: macOS Seatbelt (`seatbelt.rs`), Linux Landlock+bubblewrap (`landlock.rs`, `bwrap.rs`), Windows restricted tokens
- `SandboxManager` transforms abstract sandbox requests into platform-specific enforcement
- Policy transforms (`policy_transforms.rs`) translate permission profiles into concrete filesystem/network rules
- Violation tracking (`violation.rs`) records and responds to sandbox escapes
- **Takeaway:** For your guard agent, the sandbox concept maps to "what physical/actuator actions the agent is allowed to take" — patrol routes, sensor access boundaries, communication limits

#### 4. Hooks/Event System (`hooks/`)
- 11 named hook events: `PreToolUse`, `PostToolUse`, `PermissionRequest`, `PreCompact`, `PostCompact`, `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `SubagentStart`, `SubagentStop`, `Stop`
- Hooks are external commands (configurable in TOML) that run at lifecycle points
- Hooks can approve, modify, or block tool calls (via `PreToolUse`/`PostToolUse`)
- Matcher-based dispatch — hooks declare which tools/events they care about
- **Takeaway:** This is your "event detection" backbone. Audio events, sensor events, timeout events all become hook-like callbacks. The `Stop` hook is exactly your "guard auto-wander" loop control.

#### 5. Sub-Agent / Multi-Agent System (`codex_delegate.rs`, `session/multi_agents.rs`, `thread_manager.rs`)
- Agents can spawn sub-agents (`run_codex_thread_interactive`)
- Sub-agents have their own turn lifecycle, tools, and sandbox
- Parent session routes approval requests for sub-agents
- Agent graph store (`agent-graph-store/`) tracks relationships between agents
- Multi-agent modes: `Proactive` (auto-spawn sub-agents), `ExplicitRequestOnly`
- **Takeaway:** This is your "delegate to mini local models" system. The sub-agent pattern lets you spawn a lightweight Ollama-backed agent for repetitive tasks while the main agent handles reasoning.

#### 6. Model Provider Abstraction (`model-provider/`, `ollama/`, `lmstudio/`)
- `ModelProvider` trait — abstract over OpenAI API, Ollama, LMStudio, Amazon Bedrock
- Built-in Ollama client (`ollama/src/client.rs`) with model pulling (`pull.rs`)
- LMStudio adapter (`lmstudio/src/client.rs`)
- Auth system supports multiple providers simultaneously
- **Takeaway:** You can route different task types to different models natively. Big model for reasoning, small model for classification/tagging.

#### 7. Config System (`core/src/config/`)
- TOML-based with JSON Schema validation (`config.schema.json`)
- Layered config: global → project → runtime overrides
- Permission profiles, agent roles, model selection all configurable
- **Takeaway:** Your self-adjusting harness reads its own config, observes performance metrics, and rewrites config values. No if-else — the model decides what to change.

#### 8. Plugin System (`plugin/`, `core-plugins/`, `core-skills/`)
- Plugins declare manifests and provide tool implementations
- Skills are higher-level capabilities composed from tools
- Plugin lifecycle managed by `PluginsManager`
- **Takeaway:** Audio processing (VAD, STT, speaker ID) are all plugins. Event classification is a skill.

### Layer B: POLICY / SAFETY LAYERS (OpenAI-specific, but the patterns are universal)

These contain OpenAI's specific policy choices, but the *mechanisms* are reusable. You replace the policy content, not the structure.

#### 1. Guardian System (`core/src/guardian/`)
- `policy.md` — risk taxonomy (Data Exfiltration, Credential Probing, Persistent Security Weakening, Destructive Actions, Low-Risk Actions)
- Each tool call is reviewed against the policy
- `review.rs`, `review_session.rs` — approval request flow
- `approval_request.rs` — structured approval requests with risk levels
- **Pattern to reuse:** Your agent needs a risk assessment for every physical action (movement, communication, actuator control). Replace "data exfiltration" with "unauthorized area entry" and the structure works.

#### 2. Exec Policy (`execpolicy/`)
- Rule-based system: commands are matched against allow/deny rules
- Rules can be amended at runtime (allow-prefix, network rules)
- Pattern: `Decision` → `Evaluation` → `RuleMatch`
- Banned prefix lists (can't run `bash -c`, `node -e`, etc. without approval)
- **Pattern to reuse:** Your agent's action policy — what patrol patterns are allowed, what communication channels are approved, what escalation triggers exist.

#### 3. Safety Checks (`safety.rs`)
- `SafetyCheck::AutoApprove`, `AskUser`, `Reject`
- Assessed per-action against permission profiles and sandbox policies
- Write operations checked against writable path restrictions
- **Pattern to reuse:** Map to physical safety — auto-approve routine patrol, ask for unusual actions, reject dangerous maneuvers.

---

## Part 3: Architecture Blueprint — Autonomous Audio/Event Agent with 灵性

### Core Principle: No If-Else — Everything is Model-Driven

The agent doesn't check conditions with if/else. It observes, reasons, and acts. The "intelligence" is in the model's interpretation of context, not in hardcoded branching.

### Architecture Overview

```
┌─────────────────────────────────────────────────────────────┐
│                    AGENT HARNESS (Rust)                      │
│                                                              │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐  ┌──────────────┐│
│  │ Audio    │  │ Event    │  │ Guard    │  │ Self-Adjust  ││
│  │ Pipeline │  │ Detector │  │ Patrol   │  │ Engine       ││
│  │ Plugin   │  │ Plugin   │  │ Loop     │  │ (Meta-Agent) ││
│  └────┬─────┘  └────┬─────┘  └────┬─────┘  └──────┬───────┘│
│       │              │              │               │        │
│  ┌────┴──────────────┴──────────────┴───────────────┴────┐  │
│  │              EVENT BUS (Hook System)                   │  │
│  │  AudioEvent / MotionEvent / TimeoutEvent / UserEvent  │  │
│  └────────────────────────┬──────────────────────────────┘  │
│                           │                                  │
│  ┌────────────────────────┴──────────────────────────────┐  │
│  │              TOOL ROUTER + ORCHESTRATOR                │  │
│  │                                                        │  │
│  │  ┌─────────┐  ┌──────────┐  ┌──────────┐  ┌────────┐ │  │
│  │  │ Big     │  │ Small    │  │ Audio    │  │ Action │ │  │
│  │  │ Model   │  │ Local    │  │ STT/TTS  │  │ Tools  │ │  │
│  │  │ (Cloud) │  │ (Ollama) │  │ (Whisper)│  │ (Move, │ │  │
│  │  │         │  │          │  │          │  │ Speak) │ │  │
│  │  └─────────┘  └──────────┘  └──────────┘  └────────┘ │  │
│  └────────────────────────────────────────────────────────┘  │
│                                                              │
│  ┌────────────────────────────────────────────────────────┐  │
│  │              SANDBOX + SAFETY LAYER                    │  │
│  │  Movement bounds / Communication limits / Actuator     │  │
│  │  safety / Risk assessment per action                   │  │
│  └────────────────────────────────────────────────────────┘  │
│                                                              │
│  ┌────────────────────────────────────────────────────────┐  │
│  │              CONFIG (Self-Adjusting TOML)              │  │
│  │  Model routing rules / Patrol patterns / Thresholds    │  │
│  │  / Hook definitions / Plugin registry                  │  │
│  └────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────┘
```

### Component Details

#### 1. Audio Pipeline Plugin with 声纹识别 (Voiceprint Recognition)
Based on Codex's plugin system (`plugin/src/`) and `audio_preparation.rs`:

```
Audio Input Stream
    → VAD (Voice Activity Detection — Silero VAD or WebRTC VAD)
    → Voiceprint Extraction (speaker embedding via resemblyzer / pyannote / ECAPA-TDNN)
    → Voiceprint Matching (compare against enrolled voiceprint database)
    → STT (Whisper / faster-whisper — ONLY runs if voiceprint matched, or for unknown speakers)
    → Audio Event Classification (YAMNet / custom model — runs in parallel)
    → Emotion/Intent Detection (small local model via Ollama)
```

**Voiceprint Recognition System Design:**

The voiceprint system is a **persistent identity database** — not a classifier, a database of known speaker embeddings.

```
┌─────────────────────────────────────────────────────────┐
│               VOICEPRINT IDENTITY SYSTEM                 │
│                                                          │
│  ┌──────────────┐     ┌──────────────────────────────┐  │
│  │  ENROLLMENT  │     │     IDENTIFICATION           │  │
│  │              │     │                                │  │
│  │  Record 3-5  │     │  Incoming audio chunk          │  │
│  │  voice       │     │       │                        │  │
│  │  samples     │     │  Extract embedding (192/256-d) │  │
│  │    │         │     │       │                        │  │
│  │  Extract     │     │  Cosine similarity vs all     │  │
│  │  embeddings  │     │  enrolled embeddings           │  │
│  │    │         │     │       │                        │  │
│  │  Average →   │     │  Threshold gate:               │  │
│  │  canonical   │     │    similarity > 0.75 → KNOWN   │  │
│  │  embedding   │     │    similarity < 0.75 → UNKNOWN │  │
│  │    │         │     │       │                        │  │
│  │  Store with  │     │  KNOWN → fast path:            │  │
│  │  metadata    │     │    skip STT for known voices   │  │
│  │  (name, role,│     │    route to voice-specific     │  │
│  │   trust_level│     │    behavior profile             │  │
│  │   permissions│     │                                │  │
│  │   voice_id)  │     │  UNKNOWN → full pipeline:      │  │
│  └──────────────┘     │    STT + classify + maybe      │  │
│                       │    request enrollment           │  │
│  ┌──────────────┐     └──────────────────────────────┘  │
│  │  VOICEPRINT  │                                       │
│  │  DATABASE    │     ┌──────────────────────────────┐  │
│  │              │     │     ADAPTIVE LEARNING         │  │
│  │  speaker_001 │     │                                │  │
│  │    embedding │     │  Each new audio from a known  │  │
│  │    name      │     │  speaker refines their         │  │
│  │    trust: 0.9│     │  canonical embedding via        │  │
│  │    perms:    │     │  exponential moving average.    │  │
│  │      speak   │     │  Voiceprints adapt to aging,   │  │
│  │      command │     │  illness, mic changes over time.│  │
│  │      alert   │     │  No re-enrollment needed.       │  │
│  │              │     └──────────────────────────────┘  │
│  │  speaker_002 │                                       │
│  │    ...       │     ┌──────────────────────────────┐  │
│  └──────────────┘     │     VOICE-CONDITIONED BEHAVIOR│  │
│                       │                                │  │
│                       │  Each known voice has a         │  │
│                       │  behavior profile:              │  │
│                       │    - trust_level (0.0-1.0)      │  │
│                       │    - permissions (speak,        │  │
│                       │      command, patrol_override,  │  │
│                       │      config_change, etc.)       │  │
│                       │    - response_style              │  │
│                       │    - priority_weight             │  │
│                       │                                │  │
│                       │  The MODEL reads the profile    │  │
│                       │  and adapts its behavior — not  │  │
│                       │  if/else checking permissions.  │  │
│                       └──────────────────────────────┘  │
└─────────────────────────────────────────────────────────┘
```

**Key design decisions:**

1. **Enrollment = 3-5 samples, not 1.** Extracts embeddings from each sample, averages them into a canonical embedding. This handles noise/variation.

2. **Embedding model:** Use `resemblyzer` (192-dim, fast, Python) or `pyannote.audio` (higher accuracy, heavier) or `speechbrain ECAPA-TDNN` (best accuracy). For a Rust harness, run the embedding model as a sidecar process or via ONNX Runtime.

3. **Threshold is model-adjusted, not hardcoded.** The self-adjusting engine monitors false accept/reject rates and tunes the similarity threshold. Start at 0.75, let the meta-agent adjust.

4. **Adaptive learning:** Each confirmed audio from a known speaker slightly adjusts their canonical embedding (EMA with α=0.05). The voiceprint "ages" with the speaker without manual re-enrollment.

5. **Voice-conditioned behavior:** The MODEL sees the speaker's profile (trust level, permissions, style) and adapts its response naturally. A high-trust voice saying "stop patrol" gets immediate compliance. An unknown voice saying the same thing gets ignored or triggers an alert. The model reasons about this, not a permission check.

6. **Privacy-aware STT:** STT only runs for known voices (or when explicitly requested). Unknown voices are identified as "unknown speaker detected at zone X" without transcribing their speech — unless the config says otherwise. This is a config-driven policy, not a hardcoded rule.

- Each stage is a **tool** registered in the tool registry
- VAD runs continuously (background task, like Codex's `file-watcher`)
- Voiceprint matching triggers a `SpeakerIdentified { speaker_id, confidence, is_known }` event
- Sound classification triggers `AudioEvent { type, confidence, features }`
- All events flow through the hook system

#### 2. Event Detector Plugin
Pattern from Codex's hooks (`hooks/src/events/`):

```rust
// Not literal code — conceptual mapping
enum AgentEvent {
    AudioDetected { source: AudioSource, classification: AudioClass, confidence: f32 },
    SpeakerIdentified { speaker_id: SpeakerId, transcript: Option<String> },
    MotionEvent { zone: Zone, intensity: f32 },
    TimeoutExpired { timer: TimerName },
    UserCommand { text: String, speaker: SpeakerId },
    SystemAlert { level: AlertLevel, message: String },
    SelfAdjustmentTrigger { metric: MetricName, deviation: f32 },
}
```

Events are dispatched through the hook system:
- `PreAction` hooks can modify or block actions based on context
- `PostAction` hooks log results and update metrics
- `Stop` hooks control the patrol loop continuation

#### 3. Guard Patrol Loop
Pattern from Codex's turn system (`session/turn.rs`) + `Stop` hook:

```
loop {
    // Observe: collect sensor/audio data
    events = collect_events(poll_interval);

    // Orient: build context from events + history + memory
    context = build_context(events, memory, patrol_state);

    // Decide: model reasons about what to do
    action = model.decide(context, available_tools);

    // Act: execute the decided action through orchestrator
    result = orchestrator.run(action, safety_policy);

    // Reflect: update patrol state, adjust parameters
    self_adjust_engine.evaluate(result, metrics);

    // The Stop hook determines whether to continue
    if stop_hook.should_continue() == Stop { break; }
}
```

The key insight from Codex: **the `Stop` hook is the loop control**. In Codex, a `Stop` hook with a condition blocks the agent from stopping until the condition is met. Your guard agent's patrol loop uses the same mechanism — the agent doesn't "decide" to keep patrolling via if/else; the hook system ensures it continues until a stop condition (shift end, override command, etc.) is satisfied.

#### 4. Model Routing — Big vs. Small
Pattern from Codex's model-provider + sub-agent system:

```toml
# In your self-adjusting config
[model_routing]
# Complex reasoning → big model
[big_model]
provider = "ollama"  # or "openai", "lmstudio"
model = "llama3.1:70b"
tasks = ["planning", "anomaly_analysis", "conversation", "strategy"]

# Repetitive/simple → small local model
[small_model]
provider = "ollama"
model = "qwen2.5:3b"
tasks = ["event_classification", "tagging", "summarization", "translation", "routine_response"]
```

The tool router dispatches each tool call to the appropriate model. Classification tasks (is this sound a threat? is this voice known?) go to the fast local model. Strategic decisions (should I investigate? should I alert?) go to the big model.

**Sub-agent delegation** (from `codex_delegate.rs`): When the main agent encounters a repetitive task, it spawns a sub-agent backed by the small model. The sub-agent runs its own turn loop, returns results, and the main agent incorporates them. This is exactly Codex's `run_codex_thread_interactive` pattern.

#### 5. Multi-Provider Failover (Provider Cascade)
**What Codex has:** Codex has transport-level retry (`responses_retry.rs` — WebSocket→HTTPS fallback) and model-level fallback for compaction (`compact_model_fallback.rs` — try current model when previous fails). But it does NOT have cross-provider failover. It's designed around a single active provider.

**What you need:** A cascading provider system where failure triggers automatic escalation.

```
┌─────────────────────────────────────────────────────────────┐
│              MULTI-PROVIDER FAILOVER CASCADE                 │
│                                                              │
│  ┌─────────────────────────────────────────────────────────┐│
│  │              PROVIDER HEALTH REGISTRY                    ││
│  │                                                          ││
│  │  provider_id    │  status  │  latency  │  error_rate    ││
│  │  ───────────────┼──────────┼───────────┼─────────────── ││
│  │  deepseek-local │  healthy │  120ms    │  0.02          ││
│  │  openrouter     │  healthy │  800ms    │  0.05          ││
│  │  ollama-local   │  healthy │  45ms     │  0.00          ││
│  │  anthropic      │  degraded│  2100ms   │  0.15          ││
│  │  openai         │  down    │  timeout  │  1.00          ││
│  └─────────────────────────────────────────────────────────┘│
│                                                              │
│  Request Flow:                                               │
│                                                              │
│  ┌──────┐    ┌──────────────┐    ┌────────────────────────┐ │
│  │ Tool │───→│ Model Router │───→│ Provider Cascade       │ │
│  │ Call │    │ (selects     │    │                        │ │
│  └──────┘    │  task tier)  │    │  1. Try primary model  │ │
│              └──────────────┘    │     on primary provider│ │
│                                  │                        │ │
│                                  │  2. On failure:        │ │
│                                  │     ├─ retry same model│ │
│                                  │     │  (exponential    │ │
│                                  │     │   backoff, max 3)│ │
│                                  │     │                  │ │
│                                  │     ├─ fallback: same  │ │
│                                  │     │  provider,       │ │
│                                  │     │  different model │ │
│                                  │     │  (e.g. gpt-4o   │ │
│                                  │     │   → gpt-4o-mini) │ │
│                                  │     │                  │ │
│                                  │     └─ cascade: next   │ │
│                                  │        provider in     │ │
│                                  │        priority list   │ │
│                                  │        (same task tier)│ │
│                                  │                        │ │
│                                  │  3. On final failure:  │ │
│                                  │     → emit SystemAlert │ │
│                                  │     → meta-agent       │ │
│                                  │       rewrites provider│ │
│                                  │       priority order   │ │
│                                  └────────────────────────┘ │
└─────────────────────────────────────────────────────────────┘
```

**Provider Cascade Config:**

```toml
# providers.toml — self-adjusting, read at runtime
[providers.primary]
id = "deepseek-local"
base_url = "http://localhost:11434"
models = ["deepseek-r1:32b", "deepseek-v3:latest"]
priority = 1
tasks = ["reasoning", "planning", "conversation"]

[providers.secondary]
id = "openrouter"
base_url = "https://openrouter.ai/api/v1"
models = ["anthropic/claude-sonnet-4", "google/gemini-2.5-pro"]
priority = 2
tasks = ["reasoning", "planning"]

[providers.tertiary]
id = "ollama-local"
base_url = "http://localhost:11434"
models = ["qwen2.5:7b", "phi-3:mini"]
priority = 3
tasks = ["classification", "tagging", "routine"]  # fallback only for simple tasks

[providers.cloud-last-resort]
id = "openai"
base_url = "https://api.openai.com/v1"
models = ["gpt-4o"]
priority = 99
tasks = ["reasoning"]  # only when everything else fails

[cascade_config]
max_retries_per_model = 3
retry_backoff_base_ms = 500
retry_backoff_max_ms = 10000
same_provider_fallback = true    # try another model on same provider
cross_provider_cascade = true    # move to next provider
circuit_breaker_threshold = 5    # errors before marking provider "down"
circuit_breaker_recovery_s = 60  # how long before retrying a "down" provider
health_check_interval_s = 30     # background health probe frequency
```

**How it works — the Codex pattern extended:**

1. **Health Registry** (new): Background task probes each provider every N seconds. Tracks latency, error rate, availability. Similar to how Codex's `probe_server()` in the Ollama client checks if a server is alive, but extended to all providers.

2. **Cascade Logic** (extending `compact_model_fallback.rs`): Codex already has `should_retry_with_current_model()` which checks if an error is retryable (InvalidRequest, ServerOverloaded, InternalServerError, etc.). Extend this pattern:
   - Same error class → retry same model with backoff (up to `max_retries_per_model`)
   - After retries exhausted → try next model on same provider (if `same_provider_fallback`)
   - After all models on provider exhausted → cascade to next provider (if `cross_provider_cascade`)
   - Record model fallback via `record_model_fallback()` pattern (already in Codex)

3. **Circuit Breaker** (new): After N consecutive errors, mark provider as "down". Stop routing to it. Set a recovery timer. After recovery, send a probe request. If it succeeds, mark "healthy" again. This prevents wasting time on dead providers.

4. **Self-Adjusting Priority** (connected to meta-agent): The meta-agent observes which providers are reliable over time and rewrites the priority order. If `deepseek-local` is down 40% of the time this week, the meta-agent demotes it. No if-else — the model sees the health metrics and decides.

**Key principle: The cascade is transparent to the tool caller.** The tool router says "I need a reasoning model for this task." The cascade system picks the best available option. If it fails, it retries transparently. The tool caller never knows which provider actually served the request. This is exactly how Codex's `ToolOrchestrator` hides sandbox retry from the tool — same pattern, applied to providers.

#### 7. Self-Adjusting Engine (The 灵性 Layer)
This is the meta-agent — it monitors the harness's own performance and adjusts parameters.

Pattern from Codex's config system + guardian review:

```toml
# Self-adjustment rules (initially seeded, then model-driven)
[self_adjust]
enabled = true
evaluation_interval = "5m"
metrics = [
    "event_false_positive_rate",
    "classification_accuracy",
    "response_latency",
    "patrol_coverage_pct",
    "model_routing_efficiency"
]

# The meta-agent reads these metrics and proposes config changes
# It uses the SAME hook system — a periodic SelfAdjustmentTrigger event
# fires, the big model evaluates metrics, and writes new config values
```

How it works without if-else:
1. A periodic timer fires a `SelfAdjustmentTrigger` event
2. The big model receives: current config + recent metrics + performance history
3. The model proposes config changes (e.g., "reduce audio sensitivity threshold from 0.7 to 0.5 because false positives are high")
4. The config change goes through the same safety/review pipeline as any other action
5. The change is applied live via the config system's runtime override mechanism

**This is not if-else. The model sees the data and decides.** The same way Codex's agent sees a task and decides which tool to use — your meta-agent sees performance data and decides which parameter to adjust.

#### 8. Audio Output (TTS)
Registered as a tool in the tool registry:

```
tool: speak(text, voice, emotion, priority)
    → TTS engine (Coqui TTS, Bark, or edge-tts for low latency)
    → Audio output stream
    → PostAction hook logs the communication
```

Priority levels determine interruption behavior (matching Codex's tool cancellation system).

### Component 9: Agent Message Bus (GAP — Guardian Agent Protocol)

**NOT like Codex's approach.** Codex uses point-to-point `InterAgentCommunication` within a single process, with CRDT sync and peer mesh. That's overengineered for your use case.

Your design is simpler and better: a **shared message bus** — a chat room for agents. Any agent can post, any agent can listen. Messages are labeled, typed, encrypted, and activate dormant agents on receipt.

#### Core Concept

```
┌──────────────────────────────────────────────────────────────────┐
│                    AGENT MESSAGE BUS                              │
│                    (Guardian Agent Protocol)                       │
│                                                                    │
│   Think of it as a group chat where every agent is a member.      │
│   Agents are DORMANT until a message addresses them.              │
│   On receipt → wake up → evaluate → safety check → act.          │
│                                                                    │
│   ┌────────┐  ┌────────┐  ┌────────┐  ┌────────┐  ┌────────┐   │
│   │Mac     │  │Windows │  │iPhone  │  │Android │  │Server  │   │
│   │Agent   │  │Agent   │  │Agent   │  │Agent   │  │Agent   │   │
│   │        │  │        │  │        │  │        │  │        │   │
│   │ status:│  │ status:│  │ status:│  │ status:│  │ status:│   │
│   │ DORMANT│  │ DORMANT│  │ DORMANT│  │ DORMANT│  │ DORMANT│   │
│   └───┬────┘  └───┬────┘  └───┬────┘  └───┬────┘  └───┬────┘   │
│       │           │           │           │           │          │
│       └───────────┴───────────┴───────────┴───────────┘          │
│                           │                                       │
│                    ┌──────┴──────┐                                │
│                    │  MESSAGE    │                                │
│                    │  BUS        │                                │
│                    │  (topic-    │                                │
│                    │   based     │                                │
│                    │   pub/sub)  │                                │
│                    └──────┬──────┘                                │
│                           │                                       │
│       ┌───────────────────┼───────────────────┐                  │
│       │                   │                   │                  │
│   ┌───┴───┐          ┌───┴───┐          ┌───┴───┐              │
│   │Topic: │          │Topic: │          │Topic: │              │
│   │guard. │          │guard. │          │guard. │              │
│   │task   │          │event  │          │status │              │
│   └───────┘          └───────┘          └───────┘              │
└──────────────────────────────────────────────────────────────────┘
```

#### GAP Message Frame

Every message on the bus has this structure:

```
┌─────────────────────────────────────────────────────────────┐
│                    GAP FRAME                                 │
│                                                              │
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────┐         │
│  │   HEADER    │  │   METADATA  │  │   PAYLOAD   │         │
│  │             │  │             │  │  (AES-GCM   │         │
│  │ msg_id      │  │ msg_type    │  │   encrypted)│         │
│  │ sender_id   │  │ priority    │  │             │         │
│  │ receiver_id │  │ timestamp   │  │ The actual  │         │
│  │ topic       │  │ ttl         │  │ content:    │         │
│  │ version     │  │ reply_to    │  │ task data,  │         │
│  │             │  │ trace_id    │  │ status,     │         │
│  │             │  │             │  │ question,   │         │
│  │             │  │             │  │ etc.        │         │
│  └─────────────┘  └─────────────┘  └─────────────┘         │
│                                                              │
│  Wire format: msgpack (compact, schema-evolvable)            │
│  Transport: WebSocket (LAN) / WSS (WAN) / stdio (local)     │
│  Encryption: AES-256-GCM per-message (see below)            │
└─────────────────────────────────────────────────────────────┘
```

#### Message Types (the Task Labels)

```rust
enum GapMessageType {
    // ── Agent-to-Agent Communication ──
    Ask,             // Question: "Can you hear audio at zone 3?"
    Answer,          // Response to an Ask

    TaskSend,        // Assign a task: "Classify this audio clip"
    TaskReceive,     // Acknowledge task receipt: "Got it, working on it"
    TaskResult,      // Return task result: "Classification: door knock, 94% confidence"

    StatusUpdate,    // Proactive status: "Patrol sector B, all clear"
    Heartbeat,       // Alive check: "I'm still running, load: 0.3"

    // ── Event Bus ──
    EventBroadcast,  // Fire-and-forget event: "Audio detected at zone 2"
    EventSubscribe,  // Subscribe to event type: "I want all audio events"
    EventUnsubscribe,// Unsubscribe

    // ── Control ──
    Command,         // Direct command: "Start patrolling sector A"
    CommandAck,      // Command acknowledged
    Override,        // Emergency override: "All agents stop"

    // ── State Sync ──
    SyncPush,        // Push state update: "New voiceprint enrolled"
    SyncPull,        // Request state: "Send me the voiceprint database"
    SyncResponse,    // Response to SyncPull

    // ── Lifecycle ──
    Register,        // Agent joining the bus: "I'm mac-agent, here are my capabilities"
    Deregister,      // Agent leaving: "Shutting down for maintenance"
    Capabilities,    // Declare what I can do: "I have: audio_full, local_model, camera"
}
```

#### Message Routing

```toml
# gap-bus.toml — Bus configuration
[bus]
# Transport: "stdio" for local, "ws" for LAN, "wss" for WAN
transport = "ws"
bind = "0.0.0.0:9500"

# Topics are implicit — derived from message type + receiver_id
# No pre-registration needed. Any agent can post to any topic.

[agents]
# Agents register themselves on connect. No pre-configuration.
# The bus learns capabilities dynamically.

[encryption]
mode = "aes-256-gcm"
key_derivation = "pbkdf2"       # derive key from shared passphrase
key_rotation_interval = "24h"   # auto-rotate keys daily

[relay]
# Optional: for WAN access when agents aren't on same LAN
enabled = false
# bind = "0.0.0.0:9501"
# tls_cert = "/path/to/cert.pem"
# tls_key = "/path/to/key.pem"
```

**Routing logic:** Messages are routed by `receiver_id`:
- `receiver_id = "mac-agent"` → delivered only to mac-agent
- `receiver_id = "all"` → broadcast to every connected agent
- `receiver_id = "patrol-group"` → multicast to agents in the patrol group
- `receiver_id = "any-capable:audio_full"` → delivered to any agent that declared the `audio_full` capability

**No DNS, no mDNS, no discovery protocol.** Agents connect to the bus and register. The bus knows who's connected. New device? Just connect to the bus address and send a `Register` message. Done.

#### Encryption: AES-256-GCM Per-Message

```
┌─────────────────────────────────────────────────────────┐
│              ENCRYPTED MESSAGE WIRE FORMAT               │
│                                                          │
│  ┌──────────┬──────────┬──────────┬───────────────────┐ │
│  │ version  │ msg_id   │ nonce    │ encrypted_payload │ │
│  │ (1 byte) │ (16 byte)│ (12 byte)│ (variable)        │ │
│  └──────────┴──────────┴──────────┴───────────────────┘ │
│                                                          │
│  Key hierarchy:                                          │
│  ┌──────────────────────────────────────────────┐       │
│  │  Shared passphrase (configured on all agents)│       │
│  │         │                                     │       │
│  │    PBKDF2 derivation                          │       │
│  │         │                                     │       │
│  │  ┌──────┴──────┐                              │       │
│  │  │ Master Key  │  (256-bit, stored in OS      │       │
│  │  │             │   keychain/keystore)          │       │
│  │  └──────┬──────┘                              │       │
│  │         │                                     │       │
│  │    Per-session derivation                      │       │
│  │         │                                     │       │
│  │  ┌──────┴──────────────────────┐              │       │
│  │  │ Session Key                 │              │       │
│  │  │ (rotated every 24h or       │              │       │
│  │  │  on agent join/leave)       │              │       │
│  │  └────────────────────────────┘              │       │
│  └──────────────────────────────────────────────┘       │
│                                                          │
│  The bus itself NEVER sees plaintext.                    │
│  Even if someone captures all traffic, they see          │
│  encrypted blobs. The bus is a dumb relay.               │
│                                                          │
│  Agent-to-agent trust: verified via shared passphrase.   │
│  New agent? Give it the passphrase. It derives the same  │
│  key and can decrypt all messages. Remove an agent?      │
│  Rotate the passphrase — old agent is locked out.        │
└─────────────────────────────────────────────────────────┘
```

#### Agent Activation Flow

This is the key — agents are dormant until a message wakes them:

```
                AGENT LIFECYCLE

  ┌──────────┐    Register     ┌──────────┐
  │  OFFLINE │───────────────→│  IDLE    │
  └──────────┘                └────┬─────┘
                                   │
                          Message arrives
                          addressed to me
                                   │
                              ┌────▼─────┐
                              │  WAKE    │
                              │          │
                              │ Evaluate:│
                              │ - msg    │
                              │   type?  │
                              │ - sender │
                              │   trusted│
                              │   ?      │
                              │ - safe   │
                              │   to act?│
                              └────┬─────┘
                                   │
                     ┌─────────────┼─────────────┐
                     │             │             │
                ┌────▼────┐  ┌────▼────┐  ┌────▼────┐
                │  EXECUTE│  │  DEFER  │  │  REJECT │
                │         │  │         │  │         │
                │ Run the │  │ Queue   │  │ Send    │
                │ task    │  │ for     │  │ rejection│
                │         │  │ later   │  │ + reason│
                └────┬────┘  └────┬────┘  └────┬────┘
                     │             │             │
                     └─────────────┼─────────────┘
                                   │
                              ┌────▼─────┐
                              │ RESPOND  │
                              │          │
                              │ Send     │
                              │ result   │
                              │ back on  │
                              │ bus      │
                              └────┬─────┘
                                   │
                              ┌────▼─────┐
                              │  IDLE    │
                              │ (dormant │
                              │  again)  │
                              └──────────┘
```

#### Safety Evaluation (on every received message)

The safety check is part of the activation flow — every message is evaluated before execution. This uses the same Guardian pattern from Codex (`guardian/policy.md`) but applied to inter-agent messages:

```rust
// Conceptual — the model evaluates, not if/else
struct SafetyEvaluation {
    sender_trust_level: f32,      // from voiceprint DB or agent registry
    action_risk_level: RiskLevel, // from guardian policy
    context_appropriate: bool,    // does this make sense right now?
    resource_available: bool,     // do I have what I need to do this?
}

// The MODEL receives the message + safety context and decides:
// - Execute immediately (low risk, trusted sender)
// - Execute with monitoring (medium risk)
// - Defer and ask for confirmation (high risk, unknown sender)
// - Reject with explanation (unsafe, unauthorized)
```

#### Example: Full Message Flow

```
1. iPhone agent detects audio at zone 2
   ↓
2. iPhone → Bus: EventBroadcast {
     sender: "iphone-agent",
     receiver: "all",
     type: EventBroadcast,
     topic: "events.audio",
     payload: { zone: 2, audio_clip: <base64>, classification: null }
   }
   ↓
3. Bus delivers to all subscribed agents
   ↓
4. Mac agent wakes up (subscribed to audio events)
   → Safety check: "audio classification task, low risk, trusted source"
   → Execute: run voiceprint + classification on the audio
   ↓
5. Mac → Bus: EventBroadcast {
     sender: "mac-agent",
     receiver: "all",
     type: EventBroadcast,
     topic: "events.audio.classified",
     payload: { zone: 2, classification: "voice", speaker: "user_lucas", confidence: 0.92 }
   }
   ↓
6. Bus delivers to all subscribed agents
   ↓
7. Mac patrol agent wakes up (subscribed to classified audio events)
   → Safety check: "known speaker detected, high trust, routine"
   → Execute: log event, adjust patrol awareness
   ↓
8. If speaker says "come to zone 2":
   → Safety check: "command from trusted speaker, medium risk (movement)"
   → Execute: navigate to zone 2
```

#### Bus Implementation: Easy to Host, Easy to Expand

The bus itself is a **tiny, dumb relay server**. It doesn't understand message content. It just:
1. Accepts WebSocket connections
2. Tracks which agent_id is on which connection
3. Routes messages by `receiver_id`
4. That's it.

```rust
// The entire bus core is ~200 lines of Rust.
// It's a WebSocket relay with an agent registry.

struct AgentBus {
    agents: HashMap<AgentId, WebSocketConnection>,  // who's connected
    subscriptions: HashMap<Topic, Vec<AgentId>>,     // who listens to what
    message_log: VecDeque<GapFrame>,                 // recent messages (for replay)
}

impl AgentBus {
    fn on_message(&mut self, frame: GapFrame) {
        match frame.receiver_id {
            "all" => self.broadcast(frame),
            "any-capable:cap" => self.route_to_capable(frame, cap),
            agent_id => self.unicast(frame, agent_id),
        }
    }
}
```

**Hosting options:**
- **LAN:** Run the bus on any machine. Agents connect via `ws://192.168.1.x:9500`. Zero config.
- **WAN:** Run the bus on a VPS with TLS. Agents connect via `wss://your-bus.example.com`. Still zero config — just change the URL.
- **Self-hosted relay:** The bus binary is a single static binary. `./guardian-bus --bind 0.0.0.0:9500`. Done.
- **Expansion:** New device? Install the agent, point it at the bus URL, give it the passphrase. It registers, declares capabilities, and starts receiving messages. No configuration on the bus side.

#### What Codex Keeps vs. What's New

| From Codex | New (Custom GAP) |
|---|---|
| Agent turn loop (session/turn.rs) | Message bus (WebSocket pub/sub relay) |
| InterAgentCommunication struct → as inspiration for message types | GAP frame with labeled sender/receiver/type |
| Hook system for event dispatch | Agent activation on message receipt |
| Guardian safety evaluation | Safety check on every received message before execution |
| Sub-agent spawning (codex_delegate.rs) | Remote task delegation via TaskSend/TaskResult |
| MCP tool exposure → still useful for capability declaration | GAP Register + Capabilities messages |
| App-server daemon → still useful as the local agent runtime | Bus is separate — agents connect to it, not embed it |

### Implementation Roadmap

#### Phase 1: Scaffold from Codex
1. Fork `openai/codex`
2. Strip codex-specific tools (file editing, git, etc.)
3. Keep: agent loop, tool router, orchestrator, hooks, config, sandbox, model-provider, MCP client/server, app-server daemon
4. Add: audio pipeline crate, event detector crate, patrol loop crate

#### Phase 2: Provider Cascade + Reliability
1. Build `ProviderHealthRegistry` — background probes for all configured providers
2. Build cascade logic extending Codex's `compact_model_fallback.rs` pattern
3. Implement circuit breaker (N errors → mark down → timed recovery)
4. Build provider config (`providers.toml`) with priority ordering
5. Test: kill a provider mid-request, verify transparent failover

#### Phase 3: Voiceprint Recognition (声纹识别)
1. Build voiceprint enrollment tool (record samples → extract embeddings → store)
2. Build voiceprint identification tool (incoming audio → extract → match → identity)
3. Integrate with ONNX Runtime or sidecar Python process for embedding model
4. Build adaptive learning (EMA refinement of canonical embeddings)
5. Build voice-conditioned behavior profiles (trust, permissions, style per speaker)
6. Wire `SpeakerIdentified` events through the hook system

#### Phase 4: Audio + Event Foundation
1. Implement Audio Pipeline Plugin (VAD → voiceprint → STT → classification)
2. Implement Event Detector (wraps audio + motion + timeout into unified event bus)
3. Wire events through the hook system

#### Phase 5: Guard Loop + Model Routing
1. Implement patrol loop using Stop hook pattern
2. Configure big/small model routing through provider cascade
3. Implement sub-agent delegation for repetitive tasks
4. Test: full patrol cycle with voice commands and auto-response

#### Phase 6: Agent Message Bus (GAP Protocol)
1. Build the bus server (~200 lines Rust — WebSocket relay + agent registry)
2. Implement GAP frame encoding (msgpack) + AES-256-GCM encryption
3. Build agent connector (connect to bus, register, declare capabilities)
4. Implement message routing (unicast, broadcast, capability-based multicast)
5. Build agent activation flow (dormant → wake on message → safety check → execute → respond → dormant)
6. Implement core message types: Ask, TaskSend/Receive/Result, StatusUpdate, EventBroadcast, Command
7. Build state sync over GAP: SyncPush/SyncPull for voiceprints, config, memory
8. Test: 2 desktops + 1 phone connected to bus, verify message routing, task delegation, encrypted transfer

#### Phase 7: Self-Adjustment (灵性)
1. Add metrics collection (counters, histograms in the config system)
2. Implement meta-agent that evaluates metrics and proposes config changes
3. Wire self-adjustment through the hook system
4. Self-tune: voiceprint thresholds, provider priorities, patrol patterns, audio sensitivity
5. Fleet-wide adjustment: meta-agent sees metrics from ALL devices, adjusts per-device config
6. Role migration: meta-agent shifts "primary" role based on user presence detection
7. Test: observe the system self-correcting after injected anomalies across devices

#### Phase 8: Polish
1. Add TTS output as a tool (with per-device voice cloning for consistent voice)
2. Add patrol route optimization (model-driven, not hardcoded)
3. Add multi-agent collaboration (multiple guard agents coordinating across devices)
4. Add cross-device voiceprint sharing (federated identity database)
5. Add SwiftUI / Jetpack Compose companion apps for mobile
6. Add encrypted relay server for secure WAN mesh

### Key Insight: Why Codex's Architecture Works for This

Codex solved the hard problems you're facing:
- **How to let the model act freely while staying safe** → sandbox + orchestrator + approval pipeline
- **How to handle diverse tool types uniformly** → tool registry + typed specs
- **How to delegate work to specialized agents** → sub-agent spawning + thread management
- **How to make the system extensible without core changes** → plugins + hooks + skills
- **How to support multiple model backends** → model-provider abstraction
- **How to make the agent loop persistent and resumable** → rollout system + thread store

The "灵性" (spirit/soul) you're after comes from:
1. **Model-driven decisions at every level** — not just the main agent, but the meta-agent too
2. **Continuous self-observation** — metrics flow into the model, which flows into config changes
3. **Event-driven architecture** — the agent reacts to what happens, not polls for state
4. **Compositional tools** — complex behaviors emerge from combining simple tools, not from branching logic
