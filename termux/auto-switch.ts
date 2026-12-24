/**
 * auto-switch.ts — optional OpenRouter credential failover on provider errors.
 *
 * Install on the phone:
 *   mkdir -p ~/.config/opencode/plugin
 *   curl -fsSL https://raw.githubusercontent.com/mahimmazidul/opencode/dev/termux/auto-switch.ts \
 *     -o ~/.config/opencode/plugin/auto-switch.ts
 *
 * What it does:
 *   When an OpenRouter request fails with a provider error (502 "Provider returned
 *   error", 429 rate limit / quota, 401 auth, timeout / transport), it activates
 *   the next stored OpenRouter credential and retries immediately (delay 0).
 *   It rotates once through every stored credential per failure chain, then lets
 *   OpenCode's normal retry/backoff take over. Content-policy, invalid-request,
 *   and unsupported-operation errors are never switched on.
 *
 * Important caveats:
 *   - "Provider returned error" is usually OpenRouter's upstream model provider
 *     being overloaded, NOT your account limit. Switching accounts often will not
 *     fix it; OpenRouter routing options in opencode.jsonc (allow_fallbacks,
 *     sort, ignore) are the better fix for that case.
 *   - Rotating multiple free-tier accounts to work around per-account free quotas
 *     may violate provider terms. Use this only with accounts you are entitled
 *     to use this way.
 */
import { Plugin } from "@opencode/plugin"

const INTEGRATION = "openrouter"

const SWITCHABLE = new Set([
  "provider.internal", // 5xx, including OpenRouter's 502 "Provider returned error"
  "provider.unknown", // unrecognized provider failure
  "provider.rate-limit",
  "provider.quota",
  "provider.auth",
  "provider.timeout",
  "provider.transport",
])

type Chain = { attempt: number; tried: Set<string> }
type CredentialConnection = { type: "credential"; id: string; label: string }
type Connection = CredentialConnection | { type: "env"; name: string }
type IntegrationItem = { id: string; connections: ReadonlyArray<Connection> }

export default Plugin.define({
  id: "opencode-termux-auto-switch",
  setup: async (ctx) => {
    const chains = new Map<string, Chain>()

    const openrouterCredentials = async (): Promise<CredentialConnection[]> => {
      const list = await ctx.integration.list()
      const integrations = list.data as ReadonlyArray<IntegrationItem>
      const integration = integrations.find((item) => String(item.id) === INTEGRATION)
      return (integration?.connections ?? []).filter(
        (connection): connection is CredentialConnection => connection.type === "credential",
      )
    }

    await ctx.session.hook("retry", async (event) => {
      if (String(event.model.providerID) !== INTEGRATION) return
      if (!event.decision.retry) return

      const error = event.error
      const switchable =
        SWITCHABLE.has(error.type) || /provider returned (?:an )?error/i.test(error.message)
      if (!switchable) return

      const credentials = await openrouterCredentials()
      if (credentials.length < 2) return

      // `attempt` resets to 2 on a new failure chain, so use it to start a fresh
      // rotation once a previous chain recovered.
      let chain = chains.get(event.sessionID)
      if (!chain || chain.attempt !== event.attempt) {
        chain = { attempt: event.attempt, tried: new Set() }
        chains.set(event.sessionID, chain)
      }

      const active = await ctx.integration.connection.active(INTEGRATION)
      const currentID = active?.type === "credential" ? String(active.id) : undefined
      if (currentID) chain.tried.add(currentID)

      const currentIndex = currentID
        ? credentials.findIndex((item) => String(item.id) === currentID)
        : -1
      const start = Math.max(0, currentIndex + 1)
      const rotated = [...credentials.slice(start), ...credentials.slice(0, start)]
      const next = rotated.find((item) => !chain!.tried.has(String(item.id)))
      if (!next) return // every credential has been tried for this failure chain

      try {
        await ctx.credential.activate({ credentialID: next.id })
      } catch {
        return
      }
      chain.tried.add(String(next.id))
      event.decision = { retry: true, delay: 0 }
    })
  },
})
