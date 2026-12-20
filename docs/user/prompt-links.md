# Prompt links

A prompt link opens T3 Code with a prefilled draft—useful for sharing prompts or adding one-click fixes in pull request comments.

Links **never** auto-send or change your permission mode, branch, or worktree. They only open a draft for you to review and send.

## Create a link

- **From the composer**: Open the command palette and choose **Copy prompt link** (or **Copy prompt link with repo and model** in a project with a recognized source control host).
- **From a sent message**: Click **Copy prompt link**.
- **By hand** (URL-encode the prompt, e.g. with `encodeURIComponent`):

```text
https://<your-host>/new?prompt=Rate%20my%20swearing
https://<your-host>/new?prompt=Fix%20the%20build&repo=owner/name&provider=codex&model=gpt-5.5
t3code://new?pr=owner/name/123&prompt=Fix%20the%20failing%20check
```

| Parameter  | Description                                                       |
| ---------- | ----------------------------------------------------------------- |
| `prompt`   | Draft text (up to 8,000 characters). Required unless `pr` is set. |
| `repo`     | Repository: `owner/name` on GitHub, or a repository URL.          |
| `provider` | Provider ID (e.g. `codex`, `claude`).                             |
| `model`    | Model ID or name for that provider.                               |
| `pr`       | Pull request: `owner/name/123` on GitHub, or a pull request URL.  |

In a browser, **Copy prompt link** copies your host's own address (`https://<your-host>/new?…`). The desktop and mobile apps copy their own `t3code://new?…` link instead. Markdown on GitHub and in T3 Code does not make `t3code://` links clickable, so paste one into a browser's address bar to open it.

## How links open

A link on your host's address opens in any browser that can reach your host. A `t3code://` link opens the desktop or mobile app. Older `app.t3.codes` links still work when they reach the desktop or mobile app; opened in a browser, they go to the hosted app.

- **No `repo`**: Opens a no-project draft on your last-used machine.
- **`repo`**: Opens in your most recent project for that repo (or offers **Clone** / **Use without project**).
- **`provider` / `model`**: Applied if configured; otherwise falls back to your default with a notice.
- **`pr`**: Opens the thread linked to that PR, or prepares a new worktree draft on the PR branch after you confirm checkout.
- **Thread prompt link** (`https://<your-host>/<environment>/<thread>?prompt=…`): Prefills that thread's composer (asks before overwriting an existing draft).

`repo` and `pr` URLs work on any source control host T3 Code supports, such as GitLab or Bitbucket Cloud. Links to other hosts are refused, and a repository off GitHub is always shown with its host.

T3 Code strips invisible characters (such as zero-width and hidden tag characters) and warns you if a prompt contained them.

## Share a thread

**Copy thread** copies a Markdown link to the thread's own `t3-thread://v2/<environment>/<thread>` address, without going through a hosted app. Inside T3 Code on desktop, web, or mobile it opens the thread and pastes into any composer as a thread chip; other apps show it as plain text. Only someone connected to the machine running that thread can view it. Older `https://app.t3.codes/threads/...` links still open in place inside T3 Code.
