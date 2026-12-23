# AI Orchestra — Complete Workspace Build

AI Orchestra combines an AI tools dashboard, an in-app chat interface, a personal assistant, favourites and a prompt library.

## Run on Windows

1. Install Node.js 22.13 or newer.
2. Extract this ZIP.
3. Open the `ai-orchestra-app` folder.
4. Click the folder address bar, type `cmd`, and press Enter.
5. Type `npm start` and press Enter.
6. Open `http://127.0.0.1:3000` in your browser and create your account.

## In-app AI chat (optional setup)

The app includes a secure server-side connection to Google Gemini. It does not need a key to start or use the dashboard. To enable live Gemini responses:

1. Create a Gemini API key in Google AI Studio.
2. In the app folder, make a copy of `.env.example` named `.env`.
3. Replace the example value with your own key.
4. Start the app using the included `start-windows.bat` file, which loads `.env` without adding packages.

Keep `.env` private and do not upload it or share screenshots showing the key. The key is read by the backend and is never sent to browser JavaScript. Provider usage may have limits or charges depending on the provider's current terms and account. Check those terms before enabling it.

Without a Gemini key, dashboard, search, favourites, prompt library and local task recommendations still work. The chat explains that live chat is not configured; it does not fake an AI response. ChatGPT, Claude, Copilot, Perplexity and DeepSeek currently open their official websites with the prompt copied for you.

## Included

- Original AI Orchestra branding, logo and login/signup pages.
- Node.js server and SQLite account database.
- Passwords stored as salted scrypt hashes; session tokens stored as hashes and delivered with HttpOnly cookies.
- Dashboard with AI tool discovery and search.
- Browser-local favourites and prompt library.
- Unified chat UI with conversation history for the current session.
- Optional server-side Gemini chat endpoint with request validation and timeout.
- Personal assistant with live Gemini guidance when configured and a local recommendation fallback otherwise.
- Electron main-process source for a future desktop package.

## Important limitations

This is a local development build, not a public production service or a tested Windows installer. Only Gemini has an in-app API route in this build. Other listed services open their official websites. Before public release, add HTTPS hosting, account recovery, email verification, privacy and retention controls, persistent per-user chat history, usage quotas, monitoring, backup and security testing. Review provider API terms and costs. Do not expose provider API keys in frontend files.
