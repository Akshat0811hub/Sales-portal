const tls = require("node:tls");

function imapHostFor(smtpHost) {
  const h = String(smtpHost || "smtp.gmail.com").trim().toLowerCase();
  if (h.includes("gmail")) return "imap.gmail.com";
  if (h.includes("office365")) return "outlook.office365.com";
  if (h.startsWith("smtp.")) return "imap." + h.slice(5);
  return h;
}

const quoteImap = (s) =>
  '"' + String(s || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';

function parseDraftsMailbox(lines) {
  for (const line of lines) {
    if (!/\\Drafts\b/i.test(line)) continue;
    const quoted = line.match(/"([^"]+)"\s*$/);
    if (quoted) return quoted[1];
    const parts = line.trim().split(/\s+/);
    if (parts.length) return parts[parts.length - 1];
  }
  return "[Gmail]/Drafts";
}

async function appendImapDraft({ smtpHost, user, pass, rawMessage }) {
  const host = imapHostFor(smtpHost);
  const port = 993;
  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = "";
    let waitState = null;

    const sock = tls.connect({ host, port, servername: host });
    const timer = setTimeout(() => {
      finish(new Error("IMAP connection timed out"));
    }, 15000);

    function finish(err, val) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {}
      if (err) reject(err);
      else resolve(val);
    }

    function pumpLines() {
      while (true) {
        const idx = buffer.indexOf("\r\n");
        if (idx === -1) break;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (!waitState) continue;
        if (waitState.type === "greeting") {
          if (/^\*\s+OK/i.test(line)) {
            const cb = waitState.resolve;
            waitState = null;
            cb(line);
          } else if (/^\*\s+(BYE|NO|BAD)/i.test(line)) {
            const cb = waitState.reject;
            waitState = null;
            cb(new Error(line));
          }
        } else if (waitState.type === "continuation") {
          if (line.startsWith("+")) {
            const cb = waitState.resolve;
            waitState = null;
            cb(line);
          } else if (line.startsWith(waitState.tag + " ")) {
            const cb = waitState.reject;
            waitState = null;
            cb(new Error(line));
          }
        } else if (waitState.type === "tag") {
          waitState.lines.push(line);
          const prefix = waitState.tag + " ";
          if (line.startsWith(prefix)) {
            const rest = line.slice(prefix.length);
            const ws = waitState;
            waitState = null;
            if (/^OK\b/i.test(rest)) ws.resolve(ws.lines);
            else ws.reject(new Error(rest));
          }
        }
      }
    }

    sock.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      pumpLines();
    });
    sock.on("error", (err) => finish(err));
    sock.on("close", () => {
      if (!settled) finish(new Error("IMAP connection closed unexpectedly"));
    });

    const waitGreeting = () =>
      new Promise((res, rej) => {
        waitState = { type: "greeting", resolve: res, reject: rej };
        pumpLines();
      });
    const sendCmd = (tag, cmd) =>
      new Promise((res, rej) => {
        waitState = { type: "tag", tag, lines: [], resolve: res, reject: rej };
        sock.write(`${tag} ${cmd}\r\n`);
      });
    const sendAppend = (tag, mailbox, buf) =>
      new Promise((res, rej) => {
        waitState = { type: "continuation", tag, resolve: res, reject: rej };
        sock.write(
          `${tag} APPEND ${quoteImap(mailbox)} (\\Draft) {${buf.length}}\r\n`,
        );
      }).then(
        () =>
          new Promise((res, rej) => {
            waitState = { type: "tag", tag, lines: [], resolve: res, reject: rej };
            sock.write(buf);
            sock.write("\r\n");
          }),
      );

    (async () => {
      await waitGreeting();
      await sendCmd("A1", `LOGIN ${quoteImap(user)} ${quoteImap(pass)}`);
      const listLines = await sendCmd("A2", 'LIST "" "*"');
      const draftsBox = parseDraftsMailbox(listLines);
      await sendAppend("A3", draftsBox, rawMessage);
      try {
        sock.write("A4 LOGOUT\r\n");
      } catch {}
      finish(null, { draftsBox });
    })().catch((err) => finish(err));
  });
}

module.exports = { appendImapDraft, imapHostFor, parseDraftsMailbox };
