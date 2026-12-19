# iii gateway limits

When a Claude or Codex provider instance sends its requests through an iii gateway, T3 Code can read the gateway's pool limits with that instance's own key. The pool then shows under **Usage → Limits**, and a thread that hits a usage limit learns when the pool's model frees up again.

## Set it up

1. Give the instance its endpoint and key:
   - **Claude:** set `ANTHROPIC_BASE_URL` and either `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY` as the instance's own environment variables.
   - **Codex:** select a custom model provider in Codex's `config.toml` whose `base_url` ends in `/v1` and whose `env_key` names a variable, then set that variable as the instance's own environment variable.

   Store the key as a secret.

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

The URL must be the gateway's `/v1/iii/limits`: Claude's `ANTHROPIC_BASE_URL` followed by `/v1/iii/limits`, or Codex's `base_url` followed by `/iii/limits`. It must use HTTPS (plain HTTP only on this machine's loopback address). Leave the source's token empty, because T3 Code sends the instance's key.

## What to expect

- **Estimates.** Pool percentages are averages across the gateway's accounts and are labelled `(estimate)`. A figure the gateway withholds is not shown.
- **Warm-up.** Right after the gateway has been idle, the first read can say _Quota is not ready yet_. T3 Code tries once more after the wait the gateway asks for, which is a hint about when to retry, not a promise that the gateway will be ready. If that read also fails, it shows _Quota is unavailable for now_ until the next refresh.
- **Recovery.** Only threads on the named instance use the gateway's reset times, and only while the key, endpoint and Claude settings, including the thread's project settings, are the same as when its Claude process first ran. A Claude process that started while project settings pointed elsewhere doesn't recover from the gateway, even after those settings are gone. Recovery returns once Claude starts a new process, for example in a new thread or after restarting T3 Code.
- **When T3 Code refuses to read.** T3 Code reads nothing if the key or endpoint could come from anywhere other than the instance's own variables. That includes a Claude settings file, project settings, a `--settings` launch argument or `apiKeyHelper`. The source then shows the reason.
- **Priority header.** A Claude instance may also set `ANTHROPIC_CUSTOM_HEADERS` to the single line `X-Signalbox-Priority: normal`, and a Codex provider may set `http_headers` to just that header. Any other custom header stops the read. The limits request never sends custom headers.
- **Codex instances.** T3 Code reads the provider from Codex's own config when it checks the instance, and refuses if anything there can send another credential or change where requests go, such as `auth`, `experimental_bearer_token`, query parameters or extra headers. Recovery also needs the thread to still run with the provider it loaded with. A config change, a reload or a restart of Codex stops recovery for turns that started before it. An inherited key from T3 Code's own environment doesn't count.
- **One pool per source.** Each source shows only its instance's pool, so bind a Claude and a Codex instance to the same gateway to see both pools.

## Turn it off

Set `"enabled": false` on the source or remove it. T3 Code then stops reading the gateway and drops what it kept.
