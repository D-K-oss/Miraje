"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import {
  Archive,
  Archive as ArchiveIcon,
  CheckCircle2,
  ChevronDown,
  Copy,
  FileText,
  Inbox,
  Loader2,
  Mail,
  MinusCircle,
  Paperclip,
  PenLine,
  RefreshCw,
  Send,
  Server,
  Shield,
  Sparkles,
  Trash2,
  Unplug,
} from "lucide-react";
import { apiGet, apiSend, relativeTime } from "@/lib/miraje/api";
import type {
  InboxMessage,
  InboxMessageDetail,
  MailAccountInfo,
  MailAutomateStatus,
  MailDraftItem,
  MailProviderId,
} from "@/lib/miraje/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

type Folder = MailDraftItem["folder"];
type Tab = "inbox" | Folder;

const LOCAL_TABS: { id: Folder; label: string; icon: typeof Mail }[] = [
  { id: "drafts", label: "Drafts", icon: FileText },
  { id: "sent", label: "Sent", icon: Send },
  { id: "archive", label: "Archive", icon: Archive },
];

const PROVIDERS: {
  id: MailProviderId;
  label: string;
  blurb: string;
  icon: typeof Mail;
  passwordLabel: string;
  imapHost: string;
  smtpHost: string;
  help: string;
}[] = [
  {
    id: "gmail",
    label: "Gmail",
    blurb: "App password",
    icon: Mail,
    passwordLabel: "App password",
    imapHost: "imap.gmail.com",
    smtpHost: "smtp.gmail.com",
    help:
      "1. Gmail → Settings ⚙ → See all settings → Forwarding and POP/IMAP → enable IMAP. " +
      "2. Google Account → Security → 2-Step Verification → App passwords → create one. " +
      "3. Sign in with your address + the 16-character app password (not your normal password).",
  },
  {
    id: "proton",
    label: "Proton Mail",
    blurb: "via Bridge",
    icon: Shield,
    passwordLabel: "Bridge password",
    imapHost: "127.0.0.1",
    smtpHost: "127.0.0.1",
    help:
      "Install and sign in to the Proton Mail Bridge app on this machine (proton.me/mail/bridge), then use the address + password shown inside Bridge. " +
      "IMAP 127.0.0.1:1143 · SMTP 127.0.0.1:1025. Miraje in Docker reaches Bridge automatically via host.docker.internal.",
  },
  {
    id: "other",
    label: "Other IMAP",
    blurb: "any server",
    icon: Server,
    passwordLabel: "Password",
    imapHost: "",
    smtpHost: "",
    help: "Any provider with IMAP + SMTP: enter your servers under Advanced. Prefer an app password when your provider offers one.",
  },
];

function parseDraftEmail(result: string): { subject: string; body: string } {
  const m = result.match(/^\s*Subject:\s*(.+?)\s*\n([\s\S]*)$/);
  if (m) return { subject: m[1].trim(), body: m[2].trim() };
  return { subject: "", body: result.trim() };
}

export default function MailView() {
  /* ---------------- account + onboarding ---------------- */
  const [account, setAccount] = useState<MailAccountInfo | null>(null);
  const [docker, setDocker] = useState(false);
  const [bootLoading, setBootLoading] = useState(true);
  const [localOnly, setLocalOnly] = useState(false);

  const [provider, setProvider] = useState<MailProviderId>("gmail");
  const [cAddress, setCAddress] = useState("");
  const [cPassword, setCPassword] = useState("");
  const [cName, setCName] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [advImapHost, setAdvImapHost] = useState("");
  const [advSmtpHost, setAdvSmtpHost] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState("");

  /* ---------------- inbox ---------------- */
  const [tab, setTab] = useState<Tab>("inbox");
  const [inbox, setInbox] = useState<InboxMessage[]>([]);
  const [inboxLoading, setInboxLoading] = useState(false);
  const [inboxError, setInboxError] = useState("");
  const [openUid, setOpenUid] = useState<number | null>(null);
  const [openMsg, setOpenMsg] = useState<InboxMessageDetail | null>(null);
  const [msgLoading, setMsgLoading] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [replyDrafting, setReplyDrafting] = useState(false);

  /* ---------------- automation ---------------- */
  const [automate, setAutomate] = useState<MailAutomateStatus | null>(null);
  const [autoBusy, setAutoBusy] = useState(false);
  const [logOpen, setLogOpen] = useState(false);

  /* ---------------- local drafts ---------------- */
  const [items, setItems] = useState<MailDraftItem[]>([]);
  const [loadingItems, setLoadingItems] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [to, setTo] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [saving, setSaving] = useState(false);
  const [sending, setSending] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [draftDialogOpen, setDraftDialogOpen] = useState(false);
  const [draftDescription, setDraftDescription] = useState("");
  const [draftBusy, setDraftBusy] = useState(false);

  /* ---------------- data loading ---------------- */
  const loadAccount = useCallback(async () => {
    try {
      const res = await apiGet<{ connected: boolean; account: MailAccountInfo | null; docker: boolean }>("/api/mail/account");
      setAccount(res.account);
      setDocker(res.docker);
      return res.account;
    } catch {
      setAccount(null);
      return null;
    } finally {
      setBootLoading(false);
    }
  }, []);

  const loadItems = useCallback(async () => {
    try {
      setItems(await apiGet<MailDraftItem[]>("/api/mail"));
    } catch {
      /* drafts optional */
    } finally {
      setLoadingItems(false);
    }
  }, []);

  const loadInbox = useCallback(async (silent = false) => {
    setInboxLoading(true);
    setInboxError("");
    try {
      const res = await apiGet<{ account: string; messages: InboxMessage[] }>("/api/mail/inbox");
      setInbox(res.messages);
    } catch (err) {
      if (!silent) setInboxError(err instanceof Error ? err.message : "Could not load the inbox.");
    } finally {
      setInboxLoading(false);
    }
  }, []);

  const loadAutomate = useCallback(async () => {
    try {
      setAutomate(await apiGet<MailAutomateStatus>("/api/mail/automate"));
    } catch {
      /* optional */
    }
  }, []);

  useEffect(() => {
    void (async () => {
      const acct = await loadAccount();
      void loadItems();
      if (acct) {
        void loadInbox();
        void loadAutomate();
      }
    })();
  }, [loadAccount, loadItems, loadInbox, loadAutomate]);

  /* ---------------- onboarding actions ---------------- */
  const activeProvider = PROVIDERS.find((p) => p.id === provider) ?? PROVIDERS[0];

  const connect = async (): Promise<void> => {
    setConnectError("");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cAddress.trim())) {
      setConnectError("Enter a valid email address.");
      return;
    }
    if (cPassword.length < 4) {
      setConnectError(`Enter your ${activeProvider.passwordLabel.toLowerCase()}.`);
      return;
    }
    if (provider === "other" && (!advImapHost.trim() || !advSmtpHost.trim())) {
      setConnectError("Other providers need their IMAP and SMTP servers under Advanced.");
      return;
    }
    setConnecting(true);
    try {
      const res = await apiSend<{ connected: boolean; account: MailAccountInfo }>("/api/mail/account", "POST", {
        provider,
        address: cAddress.trim(),
        password: cPassword,
        name: cName.trim(),
        imapHost: advImapHost.trim() || undefined,
        smtpHost: advSmtpHost.trim() || undefined,
      });
      setAccount(res.account);
      setCPassword("");
      toast.success(`Connected to ${res.account.address}`);
      void loadInbox();
      void loadAutomate();
    } catch (err) {
      setConnectError(err instanceof Error ? err.message : "Connection failed.");
    } finally {
      setConnecting(false);
    }
  };

  const disconnect = async (): Promise<void> => {
    try {
      await apiSend("/api/mail/account", "DELETE");
      setAccount(null);
      setInbox([]);
      setOpenMsg(null);
      setOpenUid(null);
      setAutomate(null);
      setTab("drafts");
      toast.success("Mail account disconnected");
    } catch {
      toast.error("Could not disconnect");
    }
  };

  /* ---------------- inbox actions ---------------- */
  const openMessage = async (uid: number): Promise<void> => {
    setTab("inbox");
    setOpenUid(uid);
    setMsgLoading(true);
    setOpenMsg(null);
    try {
      const res = await apiGet<{ message: InboxMessageDetail }>(`/api/mail/inbox/${uid}`);
      setOpenMsg(res.message);
      setInbox((prev) => prev.map((m) => (m.uid === uid ? { ...m, seen: true } : m)));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not open the message.");
      setOpenUid(null);
    } finally {
      setMsgLoading(false);
    }
  };

  const summarize = async (): Promise<void> => {
    if (openUid == null) return;
    setSummarizing(true);
    try {
      const res = await apiSend<{ summary: string }>("/api/mail/ai", "POST", { action: "summarize", uid: openUid });
      setOpenMsg((prev) => (prev ? { ...prev, summary: res.summary } : prev));
      toast.success("Resume ready");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The AI request failed.");
    } finally {
      setSummarizing(false);
    }
  };

  const draftReply = async (): Promise<void> => {
    if (openUid == null) return;
    setReplyDrafting(true);
    try {
      const res = await apiSend<{ draft: MailDraftItem }>("/api/mail/ai", "POST", { action: "draft-reply", uid: openUid });
      setItems((prev) => [res.draft, ...prev]);
      openDraft(res.draft);
      toast.success("Reply drafted — review, edit and send");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The AI request failed.");
    } finally {
      setReplyDrafting(false);
    }
  };

  /* ---------------- automation actions ---------------- */
  const toggleAutomate = async (enabled: boolean): Promise<void> => {
    setAutoBusy(true);
    try {
      const res = await apiSend<MailAutomateStatus>("/api/mail/automate", "POST", { enabled });
      setAutomate(res);
      toast.success(enabled ? "Mail automation on — it replies to most mail, never jobs, no-reply or bot mail" : "Mail automation off");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not toggle automation.");
    } finally {
      setAutoBusy(false);
    }
  };

  const openLog = async (): Promise<void> => {
    setLogOpen(true);
    void loadAutomate();
  };

  /* ---------------- draft editor actions ---------------- */
  const openDraft = (item: MailDraftItem) => {
    setSelectedId(item.id);
    setTo(item.to);
    setSubject(item.subject);
    setBody(item.body);
    setEditorOpen(true);
  };

  const startCompose = () => {
    setSelectedId(null);
    setTo("");
    setSubject("");
    setBody("");
    setEditorOpen(true);
  };

  const saveDraft = async (): Promise<void> => {
    setSaving(true);
    try {
      if (selectedId) {
        const updated = await apiSend<MailDraftItem>(`/api/mail/${selectedId}`, "PATCH", { to, subject, body });
        setItems((prev) => prev.map((i) => (i.id === updated.id ? updated : i)));
      } else {
        const created = await apiSend<MailDraftItem>("/api/mail", "POST", { to, subject, body, folder: "drafts" });
        setItems((prev) => [created, ...prev]);
        setSelectedId(created.id);
      }
      toast.success("Draft saved");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save draft");
    } finally {
      setSaving(false);
    }
  };

  const sendNow = async (): Promise<void> => {
    if (!account) {
      toast.error("Connect a mail account first — see the left panel.");
      return;
    }
    if (!to.trim()) {
      toast.error("Add a recipient first");
      return;
    }
    setSending(true);
    try {
      const res = await apiSend<{ ok: boolean; sent: MailDraftItem }>("/api/mail/send", "POST", {
        to,
        subject,
        body,
        draftId: selectedId ?? undefined,
      });
      setItems((prev) => {
        const rest = prev.filter((i) => i.id !== res.sent.id);
        return [res.sent, ...rest];
      });
      setSelectedId(res.sent.id);
      toast.success(`Sent to ${res.sent.to || to}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Sending failed");
    } finally {
      setSending(false);
    }
  };

  const moveTo = async (target: Folder) => {
    if (!window.confirm(`Move this email to ${target}?`)) return;
    try {
      let id = selectedId;
      if (!id) {
        const created = await apiSend<MailDraftItem>("/api/mail", "POST", { to, subject, body, folder: "drafts" });
        setItems((prev) => [created, ...prev]);
        id = created.id;
        setSelectedId(created.id);
      }
      const updated = await apiSend<MailDraftItem>(`/api/mail/${id}`, "PATCH", { to, subject, body, folder: target });
      setItems((prev) => prev.map((i) => (i.id === updated.id ? updated : i)));
      toast.success(`Moved to ${target === "archive" ? "Archive" : "Drafts"}`);
    } catch {
      toast.error("Could not move email");
    }
  };

  const removeDraft = async () => {
    if (!selectedId) {
      setEditorOpen(false);
      return;
    }
    if (!window.confirm("Delete this email permanently?")) return;
    try {
      await apiSend(`/api/mail/${selectedId}`, "DELETE");
      setItems((prev) => prev.filter((i) => i.id !== selectedId));
      setEditorOpen(false);
      setSelectedId(null);
      toast.success("Email deleted");
    } catch {
      toast.error("Delete failed");
    }
  };

  const copyEmail = async () => {
    try {
      await navigator.clipboard.writeText(
        `To: ${to || "(unspecified)"}\nSubject: ${subject || "(no subject)"}\n\n${body}`
      );
      toast.success("Full email copied to clipboard");
    } catch {
      toast.error("Copy failed");
    }
  };

  const runAi = async (action: "improve" | "summarize") => {
    if (!body.trim()) return;
    setAiBusy(true);
    try {
      const res = await apiSend<{ result: string }>("/api/ai", "POST", { action, text: body });
      setBody(res.result.trim());
      toast.success(action === "improve" ? "Body polished" : "Body shortened");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "AI request failed");
    } finally {
      setAiBusy(false);
    }
  };

  const generateDraft = async () => {
    const desc = draftDescription.trim();
    if (!desc) {
      toast.error("Describe what the email should say");
      return;
    }
    setDraftBusy(true);
    try {
      const res = await apiSend<{ result: string }>("/api/ai", "POST", { action: "draft-email", text: desc });
      const parsed = parseDraftEmail(res.result);
      setSubject(parsed.subject);
      setBody(parsed.body);
      setDraftDialogOpen(false);
      setDraftDescription("");
      toast.success("Draft ready — review and edit");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "AI request failed");
    } finally {
      setDraftBusy(false);
    }
  };

  /* ---------------- derived ---------------- */
  const unread = inbox.filter((m) => !m.seen).length;
  const counts: Record<Folder, number> = {
    drafts: items.filter((i) => i.folder === "drafts").length,
    sent: items.filter((i) => i.folder === "sent").length,
    archive: items.filter((i) => i.folder === "archive").length,
  };
  const visibleItems = items.filter((i) => i.folder === tab);

  /* ================= ONBOARDING ================= */
  if (bootLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="size-6 animate-spin text-muted-foreground" aria-label="Loading" />
      </div>
    );
  }

  if (!account && !localOnly) {
    return (
      <div className="h-full overflow-y-auto">
        <div className="mx-auto flex max-w-lg flex-col justify-center gap-5 px-5 py-10">
          <div className="flex flex-col items-center gap-2 text-center">
            <div className="flex size-12 items-center justify-center rounded-2xl bg-accent">
              <Mail className="size-6 text-primary" aria-hidden />
            </div>
            <h1 className="text-lg font-semibold">Connect your mail</h1>
            <p className="max-w-sm text-sm text-muted-foreground">
              Miraje talks straight to your mailbox over IMAP/SMTP. Credentials are stored locally on your machine and never leave it.
            </p>
          </div>

          {/* Provider cards */}
          <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label="Mail provider">
            {PROVIDERS.map((p) => {
              const Icon = p.icon;
              const active = provider === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => {
                    setProvider(p.id);
                    setConnectError("");
                  }}
                  className={`flex flex-col items-center gap-1.5 rounded-xl border p-3 text-center transition-colors ${
                    active ? "border-primary bg-accent/60" : "border-border/60 hover:bg-accent/40"
                  }`}
                >
                  <Icon className={`size-5 ${active ? "text-primary" : "text-muted-foreground"}`} aria-hidden />
                  <span className="text-xs font-medium leading-tight">{p.label}</span>
                  <span className="text-[10px] leading-tight text-muted-foreground">{p.blurb}</span>
                </button>
              );
            })}
          </div>

          {/* Provider help */}
          <div className="rounded-xl bg-accent/40 p-3 text-xs leading-relaxed text-muted-foreground">{activeProvider.help}</div>

          {/* Credentials */}
          <div className="space-y-3">
            <Input
              value={cAddress}
              onChange={(e) => setCAddress(e.target.value)}
              placeholder="you@gmail.com"
              aria-label="Email address"
              type="email"
              autoComplete="off"
            />
            <Input
              value={cPassword}
              onChange={(e) => setCPassword(e.target.value)}
              placeholder={activeProvider.passwordLabel}
              aria-label={activeProvider.passwordLabel}
              type="password"
              autoComplete="off"
            />
            <Input
              value={cName}
              onChange={(e) => setCName(e.target.value)}
              placeholder="Your name on outgoing mail (optional)"
              aria-label="Display name"
              autoComplete="off"
            />
          </div>

          {/* Advanced */}
          <div>
            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              className="flex w-full items-center justify-between rounded-lg px-1 py-1.5 text-xs text-muted-foreground hover:text-foreground"
              aria-expanded={showAdvanced}
            >
              <span>Advanced — IMAP / SMTP servers</span>
              <ChevronDown className={`size-4 transition-transform ${showAdvanced ? "rotate-180" : ""}`} aria-hidden />
            </button>
            {showAdvanced && (
              <div className="mt-2 grid grid-cols-2 gap-2">
                <Input
                  value={advImapHost}
                  onChange={(e) => setAdvImapHost(e.target.value)}
                  placeholder={`IMAP host${activeProvider.imapHost ? ` (default ${activeProvider.imapHost}${provider === "proton" && docker ? " → host.docker.internal in Docker" : ""})` : ""}`}
                  aria-label="IMAP host"
                  className="col-span-2"
                />
                <Input
                  value={advSmtpHost}
                  onChange={(e) => setAdvSmtpHost(e.target.value)}
                  placeholder={`SMTP host${activeProvider.smtpHost ? ` (default ${activeProvider.smtpHost})` : ""}`}
                  aria-label="SMTP host"
                  className="col-span-2"
                />
              </div>
            )}
          </div>

          {connectError && (
            <p className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-600 dark:text-red-400" role="alert">
              {connectError}
            </p>
          )}

          <Button onClick={() => void connect()} disabled={connecting}>
            {connecting ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Mail className="size-4" aria-hidden />}
            {connecting ? "Testing connection…" : "Connect mailbox"}
          </Button>

          <p className="text-center text-xs text-muted-foreground">
            Prefer not to connect?{" "}
            <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => { setLocalOnly(true); setTab("drafts"); }}>
              Continue with local drafts only
            </button>
          </p>
        </div>
      </div>
    );
  }

  /* ================= MAIN VIEW ================= */
  const showInbox = Boolean(account);

  return (
    <div className="h-full flex">
      {/* Left rail */}
      <aside className="flex w-52 shrink-0 flex-col gap-1 border-r border-border/60 p-3">
        {/* Account */}
        {account ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="mb-2 flex w-full items-center gap-2 rounded-xl bg-accent/50 px-3 py-2.5 text-left transition-colors hover:bg-accent"
              >
                <Mail className="size-4 shrink-0 text-primary" aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-medium">{account.address}</span>
                  <span className="block text-[10px] capitalize text-muted-foreground">{account.provider} · connected</span>
                </span>
                <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onSelect={() => void openLog()}>
                <Sparkles className="size-4" aria-hidden />
                Automation activity
              </DropdownMenuItem>
              <DropdownMenuItem className="text-red-500" onSelect={() => void disconnect()}>
                <Unplug className="size-4" aria-hidden />
                Disconnect
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <Button size="sm" variant="outline" className="mb-2" onClick={() => setLocalOnly(false)}>
            <Mail className="size-4" aria-hidden />
            Connect mail
          </Button>
        )}

        {/* Automate switch */}
        {account && (
          <div className="mb-2 rounded-xl border border-border/60 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium">Automate replies</span>
              <Switch
                checked={Boolean(automate?.enabled)}
                disabled={autoBusy}
                onCheckedChange={(v) => void toggleAutomate(v)}
                aria-label="Toggle automatic mail replies"
              />
            </div>
            <p className="mt-1.5 text-[10px] leading-snug text-muted-foreground">
              Auto-replies to most mail — never job-related, no-reply or automated bot mail. Max {automate?.cap ?? 25}/day.
            </p>
            <button
              type="button"
              onClick={() => void openLog()}
              className="mt-1.5 text-[10px] underline underline-offset-2 text-muted-foreground hover:text-foreground"
            >
              View activity{automate ? ` · ${automate.today.replied} replied today` : ""}
            </button>
          </div>
        )}

        <Button size="sm" onClick={startCompose} className="mb-2">
          <PenLine className="size-4" aria-hidden />
          Compose
        </Button>

        {showInbox && (
          <button
            type="button"
            onClick={() => {
              setTab("inbox");
              setOpenMsg(null);
              setOpenUid(null);
            }}
            className={`flex items-center gap-2 rounded-lg px-3 py-2 text-sm transition-colors ${
              tab === "inbox" ? "bg-accent/60 font-medium" : "text-muted-foreground hover:bg-accent/40"
            }`}
          >
            <Inbox className="size-4" aria-hidden />
            <span className="flex-1 text-left">Inbox</span>
            {unread > 0 && (
              <span className="rounded-full bg-primary px-1.5 text-[10px] font-semibold tabular-nums text-primary-foreground">{unread}</span>
            )}
          </button>
        )}
        {LOCAL_TABS.map((f) => {
          const Icon = f.icon;
          return (
            <button
              key={f.id}
              type="button"
              onClick={() => {
                setTab(f.id);
                setOpenMsg(null);
                setOpenUid(null);
              }}
              className={`flex items-center gap-2 rounded-lg px-3 py-2 text-sm transition-colors ${
                tab === f.id ? "bg-accent/60 font-medium" : "text-muted-foreground hover:bg-accent/40"
              }`}
            >
              <Icon className="size-4" aria-hidden />
              <span className="flex-1 text-left">{f.label}</span>
              <span className="text-xs tabular-nums text-muted-foreground">{counts[f.id]}</span>
            </button>
          );
        })}
      </aside>

      {/* List column */}
      <div className="flex w-80 shrink-0 flex-col border-r border-border/60">
        <div className="flex items-center justify-between border-b border-border/60 px-4 py-3">
          <h1 className="text-sm font-medium capitalize">{tab === "inbox" ? "Inbox" : tab}</h1>
          {tab === "inbox" && account && (
            <Button variant="ghost" size="sm" className="h-7 w-7 p-0" aria-label="Refresh inbox" disabled={inboxLoading} onClick={() => void loadInbox()}>
              <RefreshCw className={`size-3.5 ${inboxLoading ? "animate-spin" : ""}`} aria-hidden />
            </Button>
          )}
        </div>
        <div className="flex-1 overflow-y-auto p-2">
          {tab === "inbox" ? (
            !account ? (
              <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
                <Mail className="size-8 text-muted-foreground/30" aria-hidden />
                <p className="px-6 text-xs text-muted-foreground">Connect a mailbox to see your inbox.</p>
              </div>
            ) : inboxLoading && inbox.length === 0 ? (
              <div className="space-y-2">
                {[0, 1, 2, 3, 4].map((i) => (
                  <div key={i} className="h-16 animate-pulse rounded-xl bg-accent/40" />
                ))}
              </div>
            ) : inboxError ? (
              <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
                <p className="text-xs text-red-500">{inboxError}</p>
                <Button variant="outline" size="sm" onClick={() => void loadInbox()}>
                  <RefreshCw className="size-3.5" aria-hidden />
                  Retry
                </Button>
              </div>
            ) : inbox.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
                <Inbox className="size-8 text-muted-foreground/30" aria-hidden />
                <p className="px-6 text-xs text-muted-foreground">Inbox is empty.</p>
              </div>
            ) : (
              <ul className="space-y-1">
                {inbox.map((m) => (
                  <li key={m.uid}>
                    <button
                      type="button"
                      onClick={() => void openMessage(m.uid)}
                      className={`w-full rounded-xl px-3 py-2.5 text-left transition-colors ${
                        openUid === m.uid ? "bg-accent/60" : "hover:bg-accent/40"
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        {!m.seen && <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-label="Unread" />}
                        <span className={`min-w-0 flex-1 truncate text-sm ${m.seen ? "text-muted-foreground" : "font-medium"}`}>
                          {m.fromName || m.fromAddr || "(unknown sender)"}
                        </span>
                        <span className="shrink-0 text-[10px] text-muted-foreground">{relativeTime(m.date)}</span>
                      </div>
                      <div className={`mt-0.5 truncate text-xs ${m.seen ? "text-muted-foreground/70" : "text-foreground/90"}`}>
                        {m.subject || "(no subject)"}
                      </div>
                      {m.hasAttachments && (
                        <Paperclip className="mt-1 size-3 text-muted-foreground/60" aria-label="Has attachments" />
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            )
          ) : loadingItems ? (
            <div className="space-y-2">
              {[0, 1, 2].map((i) => (
                <div key={i} className="h-16 animate-pulse rounded-xl bg-accent/40" />
              ))}
            </div>
          ) : visibleItems.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
              <Mail className="size-8 text-muted-foreground/30" aria-hidden />
              <p className="px-6 text-xs text-muted-foreground">Nothing in {tab}.</p>
            </div>
          ) : (
            <ul className="space-y-1">
              {visibleItems.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => openDraft(item)}
                    className={`w-full rounded-xl px-3 py-2.5 text-left transition-colors ${
                      selectedId === item.id && editorOpen ? "bg-accent/60" : "hover:bg-accent/40"
                    }`}
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">{item.subject || "(no subject)"}</span>
                      <span className="shrink-0 text-[10px] text-muted-foreground">{relativeTime(item.updatedAt)}</span>
                    </div>
                    <div className="mt-0.5 truncate text-xs text-muted-foreground">
                      {item.to ? `To: ${item.to}` : "No recipient"}
                    </div>
                    {item.body && (
                      <p className="mt-0.5 truncate text-xs text-muted-foreground/70">
                        {item.body.replace(/\s+/g, " ").slice(0, 80)}
                      </p>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {/* Right pane */}
      <div className="min-w-0 flex-1">
        {editorOpen ? (
          /* ---------- Draft editor ---------- */
          <div className="flex h-full flex-col">
            <div className="flex flex-wrap items-center gap-1.5 border-b border-border/60 px-4 py-2.5">
              <Button variant="outline" size="sm" disabled={saving} onClick={() => void saveDraft()}>
                <FileText className="size-4" aria-hidden />
                Save draft
              </Button>
              <Button size="sm" disabled={sending || !account} onClick={() => void sendNow()} title={account ? "Send via SMTP" : "Connect a mail account to send"}>
                {sending ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Send className="size-4" aria-hidden />}
                Send
              </Button>
              <Button variant="outline" size="sm" aria-label="Archive email" disabled={aiBusy} onClick={() => void moveTo("archive")}>
                <ArchiveIcon className="size-4" aria-hidden />
                <span className="sr-only sm:not-sr-only">Archive</span>
              </Button>
              <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-red-500" onClick={() => void removeDraft()}>
                <Trash2 className="size-4" aria-hidden />
                Delete
              </Button>
              <div className="flex-1" />
              <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => void copyEmail()}>
                <Copy className="size-4" aria-hidden />
                Copy email
              </Button>
            </div>

            <div className="flex-1 overflow-y-auto">
              <div className="mx-auto max-w-2xl px-5 py-5">
                <Input
                  value={to}
                  onChange={(e) => setTo(e.target.value)}
                  placeholder="To — someone@example.com"
                  aria-label="To"
                  className="h-9 rounded-lg border-0 bg-transparent px-0 text-sm shadow-none focus-visible:ring-0"
                />
                <div className="border-b border-border/40" />
                <Input
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  placeholder="Subject"
                  aria-label="Subject"
                  className="h-10 rounded-lg border-0 bg-transparent px-0 text-sm font-medium shadow-none focus-visible:ring-0"
                />
                <div className="border-b border-border/40" />

                {/* AI assist bar */}
                <div className="mt-3 flex items-center gap-2">
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="outline" size="sm" className="h-7 text-xs" disabled={aiBusy}>
                        {aiBusy ? (
                          <Loader2 className="size-3.5 animate-spin" aria-hidden />
                        ) : (
                          <Sparkles className="size-3.5 text-primary" aria-hidden />
                        )}
                        AI assist
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start">
                      <DropdownMenuItem onSelect={() => setDraftDialogOpen(true)}>
                        <PenLine className="size-4" aria-hidden />
                        Draft from description
                      </DropdownMenuItem>
                      <DropdownMenuItem disabled={!body.trim() || aiBusy} onSelect={() => void runAi("improve")}>
                        <Sparkles className="size-4" aria-hidden />
                        Polish
                      </DropdownMenuItem>
                      <DropdownMenuItem disabled={!body.trim() || aiBusy} onSelect={() => void runAi("summarize")}>
                        <Sparkles className="size-4" aria-hidden />
                        Shorten
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                  {aiBusy && <span className="text-xs text-muted-foreground anim-pulse-soft">Working…</span>}
                </div>

                <Textarea
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  placeholder="Write your email…"
                  aria-label="Email body"
                  className="mt-3 min-h-48 resize-none rounded-lg border-0 bg-transparent p-0 text-sm shadow-none focus-visible:ring-0"
                />
              </div>
            </div>
          </div>
        ) : tab === "inbox" && openUid != null ? (
          /* ---------- Message reader ---------- */
          <div className="flex h-full flex-col">
            <div className="flex flex-wrap items-center gap-1.5 border-b border-border/60 px-4 py-2.5">
              <Button variant="outline" size="sm" disabled={summarizing || msgLoading} onClick={() => void summarize()}>
                {summarizing ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Sparkles className="size-4 text-primary" aria-hidden />}
                Resume
              </Button>
              <Button variant="outline" size="sm" disabled={replyDrafting || msgLoading} onClick={() => void draftReply()}>
                {replyDrafting ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <PenLine className="size-4" aria-hidden />}
                Create draft
              </Button>
            </div>
            <div className="flex-1 overflow-y-auto">
              {msgLoading || !openMsg ? (
                <div className="flex h-full items-center justify-center">
                  <Loader2 className="size-6 animate-spin text-muted-foreground" aria-label="Loading message" />
                </div>
              ) : (
                <div className="mx-auto max-w-2xl px-5 py-5">
                  <h2 className="text-lg font-semibold leading-snug">{openMsg.subject}</h2>
                  <p className="mt-1.5 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground/80">{openMsg.fromName || openMsg.fromAddr}</span>
                    {openMsg.fromName && openMsg.fromAddr ? ` · ${openMsg.fromAddr}` : ""} · {new Date(openMsg.date).toLocaleString()}
                  </p>

                  {openMsg.summary && (
                    <div className="mt-4 rounded-xl border border-primary/25 bg-accent/40 p-3">
                      <p className="mb-1 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-primary">
                        <Sparkles className="size-3" aria-hidden />
                        AI resume
                      </p>
                      <p className="text-sm leading-relaxed text-foreground/90">{openMsg.summary}</p>
                    </div>
                  )}

                  {openMsg.attachmentNames.length > 0 && (
                    <div className="mt-4 flex flex-wrap gap-1.5">
                      {openMsg.attachmentNames.map((n) => (
                        <span key={n} className="flex items-center gap-1.5 rounded-full bg-accent/60 px-2.5 py-1 text-xs text-muted-foreground">
                          <Paperclip className="size-3" aria-hidden />
                          {n}
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="mt-4 whitespace-pre-wrap text-sm leading-relaxed text-foreground/90">{openMsg.text || "(empty message)"}</div>
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
            <Mail className="size-10 text-muted-foreground/30" aria-hidden />
            <p className="max-w-xs text-sm text-muted-foreground">
              {account
                ? "Select a message on the left, or compose a new email — Miraje can resume it, draft a reply, or send for you."
                : "Connect your mailbox to see the inbox, or work with local drafts."}
            </p>
          </div>
        )}
      </div>

      {/* Draft-from-description dialog */}
      <Dialog open={draftDialogOpen} onOpenChange={setDraftDialogOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-sm font-medium">Draft from description</DialogTitle>
            <DialogDescription className="text-xs">
              Describe the intent — Miraje writes the subject and body.
            </DialogDescription>
          </DialogHeader>
          <Textarea
            value={draftDescription}
            onChange={(e) => setDraftDescription(e.target.value)}
            placeholder="e.g. Politely decline the meeting on Friday, suggest next Tuesday instead, keep it short"
            aria-label="Email description"
            className="min-h-28 resize-none text-sm"
            autoFocus
          />
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setDraftDialogOpen(false)}>
              Cancel
            </Button>
            <Button size="sm" disabled={draftBusy || !draftDescription.trim()} onClick={() => void generateDraft()}>
              {draftBusy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Sparkles className="size-4" aria-hidden />}
              Generate
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Automation activity dialog */}
      <Dialog open={logOpen} onOpenChange={setLogOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="text-sm font-medium">Automation activity</DialogTitle>
            <DialogDescription className="text-xs">
              {automate
                ? `Today: ${automate.today.replied} replied · ${automate.today.skipped} skipped — cap ${automate.cap}/day. Every automatic action is logged; job-related, no-reply and automated bot mail are never answered.`
                : "Every automatic action is logged."}
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-96 overflow-y-auto">
            {!automate || automate.log.length === 0 ? (
              <p className="py-8 text-center text-xs text-muted-foreground">
                Nothing yet — automation acts on new incoming mail while it is enabled.
              </p>
            ) : (
              <ul className="space-y-2">
                {automate.log.map((l) => (
                  <li key={l.id} className="flex gap-2.5 rounded-xl border border-border/60 p-3">
                    {l.action === "replied" ? (
                      <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-500" aria-hidden />
                    ) : (
                      <MinusCircle className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="min-w-0 flex-1 truncate text-xs font-medium">
                          {l.fromName || l.fromAddr} — {l.subject || "(no subject)"}
                        </span>
                        <span className="shrink-0 text-[10px] text-muted-foreground">{relativeTime(l.createdAt)}</span>
                      </div>
                      {l.action === "replied" ? (
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          Replied{l.replySubject ? ` · ${l.replySubject}` : ""}
                          {l.reason ? ` — ${l.reason}` : ""}
                        </p>
                      ) : (
                        <p className="mt-0.5 text-xs text-muted-foreground">Skipped — {l.reason}</p>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
