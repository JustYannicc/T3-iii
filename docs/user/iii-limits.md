# iii gateway limits

When a Claude provider instance sends its requests through an iii gateway, T3 Code can read the gateway's pool limits with that instance's own key. The pool then shows under **Usage → Limits**, and a thread that hits a usage limit learns when the pool's model frees up again.

## Set it up

1. Give the Claude instance its endpoint and key as its own environment variables: `ANTHROPIC_BASE_URL` and either `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY`. Store the key as a secret.
2. Add a source to `settings.json` that names the instance:

```json
{
  "usageLimitSources": {
    "my-gateway": {
      "kind": "http",
      "url": "https://gateway.example/v1/iii/limits",
      "providerInstanceId": "my-claude"
    }
  }
}
```

The URL must be the instance's `ANTHROPIC_BASE_URL` followed by `/v1/iii/limits`, over HTTPS (plain HTTP only on this machine's loopback address). Leave the source's token empty, because T3 Code sends the instance's key.

## What to expect

- **Estimates.** Pool percentages are averages across the gateway's accounts and are labelled `(estimate)`. A figure the gateway withholds is not shown.
- **Warm-up.** Right after the gateway has been idle, the first read can say _Quota is not ready yet_. T3 Code tries once more after the wait the gateway asks for, which is a hint about when to retry, not a promise that the gateway will be ready. If that read also fails, it shows _Quota is unavailable for now_ until the next refresh.
- **Recovery.** Only threads on the named instance use the gateway's reset times, and only while the key, endpoint and Claude settings, including the thread's project settings, are the same as when its session first ran. A Claude process that started while project settings pointed elsewhere doesn't recover from the gateway, even after those settings are gone. Recovery returns once Claude starts a new process for the thread, for example after you change its model or permission mode, or in a new thread.
- **When T3 Code refuses to read.** T3 Code reads nothing if the key or endpoint could come from anywhere other than the instance's own variables. That includes a Claude settings file, project settings, a `--settings` launch argument or `apiKeyHelper`. The source then shows the reason.
- **Priority header.** An instance may also set `ANTHROPIC_CUSTOM_HEADERS` to the single line `X-Signalbox-Priority: normal`. Any other custom header stops the read. The limits request never sends custom headers.
- **Codex instances** can't be bound yet. A Codex pool on the same gateway still shows under the Claude-bound source, but it never affects a Codex thread.

## Turn it off

Set `"enabled": false` on the source or remove it. T3 Code then stops reading the gateway and drops what it kept.
