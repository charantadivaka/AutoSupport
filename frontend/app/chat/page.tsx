"use client";

import { useEffect, useState, useRef } from "react";
import Link from "next/link";
import {
  Bot,
  Send,
  Plus,
  Headphones,
  User,
  Clock,
  Sparkles,
  ArrowLeft,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  BookOpen,
  FileText,
  ChevronDown,
  ChevronUp,
  Menu,
  X,
} from "lucide-react";
import { useAuth } from "../../context/auth-context";
import {
  Conversation,
  Message,
  PaginationMeta,
  conversationsApi,
  realtimeApi,
  subscribeRealtimeStream,
  ticketsApi,
} from "../../lib/api";

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "An unexpected error occurred";
}

export default function ChatPage() {
  const { user, isAuthenticated, isLoading: authLoading } = useAuth();
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [convPage, setConvPage] = useState<number>(1);
  const [convMeta, setConvMeta] = useState<PaginationMeta | null>(null);
  const [activeConversation, setActiveConversation] = useState<Conversation | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [inputContent, setInputContent] = useState<string>("");
  const [loadingList, setLoadingList] = useState<boolean>(true);
  const [sending, setSending] = useState<boolean>(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [escalating, setEscalating] = useState<boolean>(false);
  const [escalationNotice, setEscalationNotice] = useState<string | null>(null);
  const [expandedSources, setExpandedSources] = useState<Record<string, boolean>>({});
  const [csatRating, setCsatRating] = useState<number>(5);
  const [csatComment, setCsatComment] = useState<string>("");
  const [csatSubmitted, setCsatSubmitted] = useState<boolean>(false);
  const [submittingCsat, setSubmittingCsat] = useState<boolean>(false);
  const [csatError, setCsatError] = useState<string | null>(null);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState<boolean>(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const sendingRef = useRef<boolean>(false);
  const activeConversationIdRef = useRef<string | undefined>(undefined);

  const syncCsatForConversation = (conv: Conversation | null) => {
    const alreadyRated = (conv?.messages || []).some((m) => Boolean(m.feedback));
    setCsatSubmitted(alreadyRated);
    setCsatRating(5);
    setCsatComment("");
  };

  const csatTargetTicket =
    activeConversation?.tickets?.find((t) => t.status === "RESOLVED") ??
    activeConversation?.tickets?.[0];
  const hasRateableMessage = (activeConversation?.messages || []).some(
    (m) => m.sender === "AI" || m.sender === "AGENT" || m.sender === "SYSTEM"
  );
  const canShowCsat =
    Boolean(activeConversation) &&
    Boolean(csatTargetTicket?.id) &&
    hasRateableMessage &&
    (activeConversation?.status === "RESOLVED" ||
      csatTargetTicket?.status === "RESOLVED");

  const handleSubmitCsat = async (e: React.FormEvent) => {
    e.preventDefault();
    const ticketId = csatTargetTicket?.id;
    if (!ticketId) return;

    setSubmittingCsat(true);
    setCsatError(null);
    try {
      await ticketsApi.submitFeedback(ticketId, csatRating, csatComment);
      setCsatSubmitted(true);
    } catch (err: unknown) {
      setCsatError("Failed to submit rating: " + getErrorMessage(err));
    } finally {
      setSubmittingCsat(false);
    }
  };

  const toggleSources = (msgId: string) => {
    setExpandedSources((prev) => ({
      ...prev,
      [msgId]: !prev[msgId],
    }));
  };

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  };

  const refreshConversationList = async (targetPage = convPage) => {
    if (!isAuthenticated) return;
    try {
      const res = await conversationsApi.getAll(targetPage);
      setConversations(res.data);
      setConvMeta(res.meta);
    } catch (err: unknown) {
      console.error("Failed to refresh conversations", err);
    }
  };

  const loadConversationDetails = async (id: string) => {
    setMobileSidebarOpen(false);
    try {
      const conv = await conversationsApi.getById(id);
      activeConversationIdRef.current = conv.id;
      setActiveConversation(conv);
      setMessages(conv.messages || []);
      setEscalationNotice(null);
      setSendError(null);
      setCsatError(null);
      syncCsatForConversation(conv);
      setTimeout(scrollToBottom, 100);
    } catch (err: unknown) {
      setSendError("Failed to load conversation: " + getErrorMessage(err));
    }
  };

  useEffect(() => {
    if (!isAuthenticated) {
      return;
    }

    let cancelled = false;
    conversationsApi
      .getAll(convPage)
      .then(async (res) => {
        if (cancelled) return;
        setConversations(res.data);
        setConvMeta(res.meta);
        if (res.data.length > 0 && !activeConversationIdRef.current) {
          const conv = await conversationsApi.getById(res.data[0].id);
          if (cancelled) return;
          setActiveConversation(conv);
          setMessages(conv.messages || []);
          setEscalationNotice(null);
          setSendError(null);
          syncCsatForConversation(conv);
        } else if (res.data.length === 0 && !activeConversationIdRef.current) {
          setActiveConversation(null);
          setMessages([]);
          syncCsatForConversation(null);
        }
      })
      .catch((err: unknown) => {
        console.error("Failed to load conversations", err);
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingList(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, convPage]);

  const activeConversationId = activeConversation?.id;
  const activeConversationStatus = activeConversation?.status;
  useEffect(() => {
    activeConversationIdRef.current = activeConversationId;
  }, [activeConversationId]);

  useEffect(() => {
    if (!isAuthenticated || !activeConversationId || activeConversationStatus === "RESOLVED") {
      return;
    }

    let cancelled = false;

    const refreshThread = () => {
      if (sendingRef.current) return;
      conversationsApi
        .getById(activeConversationId)
        .then((conv) => {
          if (cancelled || sendingRef.current) return;
          setActiveConversation(conv);
          setMessages(conv.messages || []);
          setCsatSubmitted((conv.messages || []).some((m) => Boolean(m.feedback)));
          setConversations((prev) =>
            prev.map((c) => (c.id === conv.id ? { ...c, status: conv.status, updatedAt: conv.updatedAt } : c)),
          );
        })
        .catch(() => {
          // Ignore transient polling/refresh errors
        });
    };

    const unsubscribeStream = subscribeRealtimeStream({
      url: realtimeApi.conversationStreamUrl(activeConversationId),
      events: {
        "conversation.updated": refreshThread,
      },
      onReconnected: refreshThread,
    });

    // Fallback safety poll in case cross-origin SSE cookies are unavailable
    const interval = setInterval(refreshThread, 15000);

    return () => {
      cancelled = true;
      unsubscribeStream();
      clearInterval(interval);
    };
  }, [isAuthenticated, activeConversationId, activeConversationStatus]);

  useEffect(() => {
    scrollToBottom();
  }, [messages]);

  const handleStartNewChat = async () => {
    setMobileSidebarOpen(false);
    try {
      const newConv = await conversationsApi.create();
      activeConversationIdRef.current = newConv.id;
      setConvPage(1);
      setConversations((prev) => [newConv, ...prev.filter((c) => c.id !== newConv.id)]);
      setActiveConversation(newConv);
      setMessages(newConv.messages || []);
      setEscalationNotice(null);
      setSendError(null);
      setCsatError(null);
      syncCsatForConversation(newConv);
      void refreshConversationList(1);
    } catch (err: unknown) {
      setSendError("Failed to create conversation: " + getErrorMessage(err));
    }
  };

  const handleSendMessage = async (e?: React.FormEvent, customText?: string) => {
    if (e) e.preventDefault();
    const textToSend = customText || inputContent;
    if (!textToSend.trim() || sending) return;

    const convId = activeConversation?.id;

    setSending(true);
    sendingRef.current = true;
    setSendError(null);
    if (!customText) {
      setInputContent("");
    }

    const tempId = "temp-" + Date.now();
    const tempUserMsg: Message = {
      id: tempId,
      conversationId: convId || "pending",
      sender: "CUSTOMER",
      content: textToSend,
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, tempUserMsg]);

    try {
      if (!convId) {
        const newConv = await conversationsApi.create(textToSend);
        activeConversationIdRef.current = newConv.id;
        setConvPage(1);
        setConversations((prev) => [newConv, ...prev.filter((c) => c.id !== newConv.id)]);
        setActiveConversation(newConv);
        setMessages(newConv.messages || []);
        syncCsatForConversation(newConv);
        void refreshConversationList(1);
        return;
      }

      // Send to backend
      const updatedMessages = await conversationsApi.sendMessage(convId, textToSend);
      if (activeConversationIdRef.current === convId) {
        setMessages(updatedMessages);
      }

      // Refresh active conversation status (e.g. if escalated to WAITING_AGENT) and sidebar preview
      conversationsApi
        .getById(convId)
        .then((conv) => {
          if (activeConversationIdRef.current === convId) {
            setActiveConversation(conv);
          }
        })
        .catch(console.error);
      void refreshConversationList(convPage);
    } catch (err: unknown) {
      setMessages((prev) => prev.filter((m) => m.id !== tempId));
      if (!customText) {
        setInputContent((prev) => prev || textToSend);
      }
      setSendError("Failed to send message: " + getErrorMessage(err));
    } finally {
      sendingRef.current = false;
      setSending(false);
      setTimeout(scrollToBottom, 50);
    }
  };

  const handleEscalateToHuman = async () => {
    if (!activeConversation) return;
    setEscalating(true);
    setSendError(null);
    try {
      const lastMessage = messages[messages.length - 1]?.content || "Customer requested human escalation";
      const ticket = await ticketsApi.create({
        conversationId: activeConversation.id,
        subject: `Escalation from Chat (${activeConversation.id.slice(0, 8)})`,
        description: lastMessage,
        priority: "HIGH",
        category: "Human Escalation",
      });

      await loadConversationDetails(activeConversation.id);
      setEscalationNotice(`Ticket #${ticket.id.slice(0, 8)} created. Support team notified.`);
    } catch (err: unknown) {
      setSendError("Escalation failed: " + getErrorMessage(err));
    } finally {
      setEscalating(false);
    }
  };

  if (authLoading) {
    return (
      <div className="min-h-screen bg-slate-950 flex items-center justify-center text-slate-400 text-xs">
        <RefreshCw className="w-5 h-5 animate-spin mr-2" />
        Checking authentication session...
      </div>
    );
  }

  if (!isAuthenticated) {
    return (
      <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center p-6 text-center">
        <div className="w-12 h-12 rounded-2xl bg-indigo-500/10 border border-indigo-500/20 text-indigo-400 flex items-center justify-center mb-4">
          <Bot className="w-6 h-6" />
        </div>
        <h1 className="text-xl font-bold text-white mb-2">Customer Chat Authentication Required</h1>
        <p className="text-xs text-slate-400 max-w-sm mb-6">
          Please sign in to access your persistent AI support threads and ticket escalation queue.
        </p>
        <Link
          href="/login"
          className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-medium text-xs shadow-lg shadow-indigo-600/30 transition-all"
        >
          Sign In to Continue
        </Link>
      </div>
    );
  }

  return (
    <div className="h-screen flex flex-col bg-slate-950 text-slate-100 overflow-hidden">
      {/* Top Header */}
      <header className="h-14 border-b border-slate-800 bg-slate-900/60 backdrop-blur-md px-3 sm:px-4 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
          <button
            type="button"
            onClick={() => setMobileSidebarOpen((open) => !open)}
            aria-label="Toggle conversations sidebar"
            className="md:hidden p-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-800 text-slate-300 hover:text-white transition-colors"
          >
            {mobileSidebarOpen ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
          </button>
          <Link
            href="/"
            aria-label="Back to Platform Home"
            className="p-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-800 text-slate-400 hover:text-white transition-colors"
            title="Back to Platform Home"
          >
            <ArrowLeft className="w-4 h-4" />
          </Link>
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-indigo-600 flex items-center justify-center shrink-0">
              <Bot className="w-4 h-4 text-white" />
            </div>
            <div className="truncate">
              <span className="font-bold text-sm text-white">AutoSupport AI Chat</span>
              <span className="text-[10px] text-slate-400 ml-2 hidden sm:inline">Phase 3 Customer Workflow</span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <span className="text-xs text-slate-400 hidden sm:inline">
            Logged in as: <span className="font-semibold text-white">{user?.name}</span> ({user?.role})
          </span>
          <Link
            href="/agent"
            className="inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-lg bg-purple-600/20 hover:bg-purple-600/30 text-purple-300 border border-purple-500/30 transition-colors"
          >
            <Headphones className="w-3.5 h-3.5" />
            <span>Agent Inbox</span>
          </Link>
        </div>
      </header>

      {/* Main Workspace: Sidebar + Chat Thread */}
      <div className="flex-1 flex overflow-hidden relative">
        {mobileSidebarOpen && (
          <div
            onClick={() => setMobileSidebarOpen(false)}
            className="fixed inset-0 top-14 z-30 bg-black/60 md:hidden"
            aria-hidden="true"
          />
        )}
        {/* Left Sidebar: Conversations List */}
        <aside
          className={`${
            mobileSidebarOpen
              ? "fixed inset-y-0 top-14 left-0 z-40 flex bg-slate-950 shadow-2xl"
              : "hidden md:flex bg-slate-900/30"
          } w-72 sm:w-80 border-r border-slate-800 flex-col shrink-0`}
        >
          <div className="p-3 border-b border-slate-800">
            <button
              onClick={handleStartNewChat}
              className="w-full flex items-center justify-center gap-2 py-2 px-3 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-medium text-xs shadow-md shadow-indigo-600/20 transition-all"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New Conversation</span>
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-2 space-y-1">
            {loadingList ? (
              <div className="p-4 text-center text-xs text-slate-500">Loading sessions...</div>
            ) : conversations.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500 space-y-2">
                <Clock className="w-6 h-6 mx-auto text-slate-600" />
                <p>No conversation history yet.</p>
                <p className="text-[11px] text-slate-600">Click &quot;New Conversation&quot; or ask a question to start.</p>
              </div>
            ) : (
              conversations.map((conv) => {
                const isActive = activeConversation?.id === conv.id;
                const lastMsg = conv.messages?.[0]?.content || "New conversation";
                return (
                  <button
                    key={conv.id}
                    onClick={() => loadConversationDetails(conv.id)}
                    className={`w-full text-left p-3 rounded-xl transition-all ${
                      isActive
                        ? "bg-slate-800 text-white border border-slate-700 shadow-sm"
                        : "hover:bg-slate-900/60 text-slate-400 hover:text-slate-200 border border-transparent"
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <span className="font-medium text-xs text-slate-200 truncate max-w-[170px]">
                        {conv.id.slice(0, 8)}...
                      </span>
                      <span
                        className={`text-[9px] px-1.5 py-0.2 rounded font-semibold ${
                          conv.status === "ACTIVE"
                            ? "bg-emerald-500/20 text-emerald-400 border border-emerald-500/30"
                            : conv.status === "WAITING_AGENT"
                            ? "bg-amber-500/20 text-amber-400 border border-amber-500/30"
                            : "bg-slate-800 text-slate-400"
                        }`}
                      >
                        {conv.status}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-500 truncate leading-relaxed">{lastMsg}</p>
                    <div className="text-[9px] text-slate-600 mt-1 flex items-center justify-between">
                      <span>{new Date(conv.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                      <span>{conv._count?.messages || 0} messages</span>
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {convMeta && convMeta.totalPages > 1 && (
            <div className="p-2.5 border-t border-slate-800 flex items-center justify-between text-[11px] text-slate-400">
              <button
                type="button"
                disabled={!convMeta.hasPreviousPage}
                onClick={() => setConvPage((p) => Math.max(1, p - 1))}
                className="px-2 py-1 rounded bg-slate-800/80 hover:bg-slate-800 disabled:opacity-40"
              >
                Prev
              </button>
              <span className="font-mono">
                {convMeta.page}/{convMeta.totalPages}
              </span>
              <button
                type="button"
                disabled={!convMeta.hasNextPage}
                onClick={() => setConvPage((p) => p + 1)}
                className="px-2 py-1 rounded bg-slate-800/80 hover:bg-slate-800 disabled:opacity-40"
              >
                Next
              </button>
            </div>
          )}
        </aside>

        {/* Right Chat Thread */}
        <section className="flex-1 flex flex-col bg-slate-950 overflow-hidden">
          {/* Thread Status Bar */}
          {activeConversation ? (
            <div className="h-12 border-b border-slate-800/80 bg-slate-900/40 px-6 flex items-center justify-between shrink-0">
              <div className="flex items-center gap-3">
                <span className="text-xs text-slate-400">
                  Thread: <code className="text-slate-300">{activeConversation.id.slice(0, 8)}</code>
                </span>
                <span
                  className={`text-[10px] px-2 py-0.5 rounded-full font-semibold ${
                    activeConversation.status === "WAITING_AGENT"
                      ? "bg-amber-500/10 text-amber-400 border border-amber-500/20"
                      : activeConversation.status === "RESOLVED"
                      ? "bg-purple-500/10 text-purple-400 border border-purple-500/20"
                      : "bg-emerald-500/10 text-emerald-400 border border-emerald-500/20"
                  }`}
                >
                  Status: {activeConversation.status}
                </span>
              </div>

              {activeConversation.status === "ACTIVE" &&
                !(activeConversation.tickets || []).some((t) => t.status !== "RESOLVED") && (
                <button
                  onClick={handleEscalateToHuman}
                  disabled={escalating}
                  className="inline-flex items-center gap-1.5 text-xs px-3 py-1 rounded-lg bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 border border-amber-500/30 font-medium transition-colors"
                >
                  <Headphones className="w-3.5 h-3.5" />
                  <span>{escalating ? "Escalating..." : "Ask for Human Agent"}</span>
                </button>
              )}
            </div>
          ) : null}

          {/* Escalation notice banner */}
          {escalationNotice && (
            <div className="bg-amber-500/10 border-b border-amber-500/20 px-6 py-2 text-xs text-amber-300 flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 text-amber-400" />
              <span>{escalationNotice}</span>
            </div>
          )}

          {/* Messages Container */}
          <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
            {!activeConversation || messages.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center text-center max-w-md mx-auto space-y-4">
                <div className="w-12 h-12 rounded-2xl bg-indigo-500/10 border border-indigo-500/20 text-indigo-400 flex items-center justify-center">
                  <Bot className="w-6 h-6" />
                </div>
                <div>
                  <h3 className="font-bold text-sm text-white">How can we help you today?</h3>
                  <p className="text-xs text-slate-400 mt-1">
                    Ask questions about products, shipping, returns, or request human support.
                  </p>
                </div>
                <div className="w-full space-y-2 pt-2">
                  <button
                    onClick={() => handleSendMessage(undefined, "What is the return and refund policy?")}
                    className="w-full text-left p-3 rounded-xl bg-slate-900/60 border border-slate-800 text-xs text-slate-300 hover:border-indigo-500/40 transition-colors"
                  >
                    💡 What is the return and refund policy?
                  </button>
                  <button
                    onClick={() => handleSendMessage(undefined, "How long does standard delivery take?")}
                    className="w-full text-left p-3 rounded-xl bg-slate-900/60 border border-slate-800 text-xs text-slate-300 hover:border-indigo-500/40 transition-colors"
                  >
                    📦 How long does standard delivery take?
                  </button>
                  <button
                    onClick={() => handleSendMessage(undefined, "I need to speak with a human support agent")}
                    className="w-full text-left p-3 rounded-xl bg-slate-900/60 border border-slate-800 text-xs text-slate-300 hover:border-amber-500/40 transition-colors"
                  >
                    🙋 I need to speak with a human support agent
                  </button>
                </div>
              </div>
            ) : (
              messages.map((msg) => {
                const isCustomer = msg.sender === "CUSTOMER";
                const isSystem = msg.sender === "SYSTEM";
                const isAgent = msg.sender === "AGENT";

                if (isSystem) {
                  return (
                    <div key={msg.id} className="flex justify-center my-3">
                      <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-amber-500/10 border border-amber-500/20 text-amber-300 text-xs">
                        <AlertCircle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                        <span>{msg.content}</span>
                      </div>
                    </div>
                  );
                }

                return (
                  <div
                    key={msg.id}
                    className={`flex gap-3 max-w-2xl ${
                      isCustomer ? "ml-auto flex-row-reverse" : "mr-auto"
                    }`}
                  >
                    {/* Avatar */}
                    <div
                      className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 text-xs font-bold ${
                        isCustomer
                          ? "bg-indigo-600 text-white"
                          : isAgent
                          ? "bg-purple-600 text-white"
                          : "bg-slate-800 text-indigo-400 border border-slate-700"
                      }`}
                    >
                      {isCustomer ? <User className="w-4 h-4" /> : isAgent ? <Headphones className="w-4 h-4" /> : <Bot className="w-4 h-4" />}
                    </div>

                    {/* Content Card */}
                    <div
                      className={`rounded-2xl p-4 text-xs leading-relaxed ${
                        isCustomer
                          ? "bg-indigo-600 text-white rounded-tr-none shadow-md shadow-indigo-600/10"
                          : isAgent
                          ? "bg-purple-950/40 border border-purple-500/30 text-purple-100 rounded-tl-none shadow-md shadow-purple-500/10"
                          : "bg-slate-900 border border-slate-800 text-slate-200 rounded-tl-none shadow-md"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-4 mb-1">
                        <span className="font-semibold text-[11px] opacity-80">
                          {isCustomer ? "You" : isAgent ? "Human Support Agent" : "AutoSupport AI Assistant"}
                        </span>
                        <span className="text-[10px] opacity-50">
                          {new Date(msg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                        </span>
                      </div>
                      <p className="whitespace-pre-wrap">{msg.content}</p>

                      {/* Phase 4 AI Classification & Model Metadata */}
                      {msg.sender === "AI" && (
                        <div className="mt-2.5 pt-2 border-t border-slate-800/80 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                            <span className="px-1.5 py-0.5 rounded bg-indigo-500/10 text-indigo-300 border border-indigo-500/20 font-medium">
                              {msg.metadata?.classification?.intent
                                ? msg.metadata.classification.intent.replace(/_/g, " ").toUpperCase()
                                : "GENERAL FAQ"}
                            </span>
                            {typeof msg.metadata?.classification?.confidenceScore === "number" && (
                              <span className="px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-300 border border-emerald-500/20">
                                {Math.round(msg.metadata.classification.confidenceScore * 100)}% Confidence
                              </span>
                            )}
                            {msg.metadata?.modelUsed && (
                              <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">
                                {msg.metadata.modelUsed}
                              </span>
                            )}
                            {msg.metadata?.latencyMs !== undefined && (
                              <span className="text-slate-500">
                                {msg.metadata.latencyMs}ms
                              </span>
                            )}
                          </div>
                          {msg.metadata?.classification?.reasoning && (
                            <p className="text-[10px] text-slate-400 italic">
                              &ldquo;{msg.metadata.classification.reasoning}&rdquo;
                            </p>
                          )}
                        </div>
                      )}

                      {/* Phase 5 Grounded RAG Citations */}
                      {msg.sender === "AI" && msg.sources && msg.sources.length > 0 && (
                        <div className="mt-2.5 pt-2 border-t border-slate-800/80">
                          <button
                            type="button"
                            onClick={() => toggleSources(msg.id)}
                            className="flex items-center justify-between w-full text-[11px] font-medium text-emerald-400 bg-emerald-950/30 hover:bg-emerald-950/50 border border-emerald-500/20 px-2.5 py-1.5 rounded-lg transition-colors"
                          >
                            <div className="flex items-center gap-1.5">
                              <BookOpen className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                              <span>Verified Sources ({msg.sources.length} {msg.sources.length === 1 ? "source" : "sources"} cited)</span>
                            </div>
                            {expandedSources[msg.id] ? (
                              <ChevronUp className="w-3.5 h-3.5 shrink-0" />
                            ) : (
                              <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                            )}
                          </button>

                          {expandedSources[msg.id] && (
                            <div className="mt-2 space-y-2">
                              {msg.sources.map((src, idx) => {
                                const docTitle = src.documentChunk?.document?.title || "Knowledge Base Document";
                                const page = src.documentChunk?.pageNumber;
                                const snippet = src.documentChunk?.content || "";
                                const score = src.relevanceScore !== undefined && src.relevanceScore !== null
                                  ? Math.round(src.relevanceScore * 100)
                                  : null;

                                return (
                                  <div
                                    key={src.id || idx}
                                    className="p-2.5 rounded-lg bg-slate-950/80 border border-slate-800 text-[11px] text-slate-300 space-y-1.5"
                                  >
                                    <div className="flex items-center justify-between font-semibold text-slate-200">
                                      <div className="flex items-center gap-1.5 truncate">
                                        <FileText className="w-3 h-3 text-emerald-400 shrink-0" />
                                        <span className="truncate">{docTitle}</span>
                                        {page && (
                                          <span className="text-[10px] text-slate-400 bg-slate-800 px-1.5 py-0.5 rounded shrink-0">
                                            Page {page}
                                          </span>
                                        )}
                                      </div>
                                      {score !== null && (
                                        <span className="text-[10px] text-emerald-400 font-mono shrink-0 ml-2">
                                          {score}% match
                                        </span>
                                      )}
                                    </div>
                                    <p className="text-[10px] text-slate-400 bg-slate-900/60 p-2 rounded border border-slate-800/80 font-mono leading-relaxed max-h-24 overflow-y-auto">
                                      &ldquo;{snippet}&rdquo;
                                    </p>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}

            {sending && (
              <div className="flex gap-3 max-w-2xl mr-auto">
                <div className="w-8 h-8 rounded-xl bg-slate-800 text-indigo-400 border border-slate-700 flex items-center justify-center shrink-0">
                  <Bot className="w-4 h-4" />
                </div>
                <div className="bg-slate-900 border border-slate-800 rounded-2xl rounded-tl-none p-3.5 text-xs text-slate-400 flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-indigo-400 animate-ping" />
                  <span>AI assistant is processing question...</span>
                </div>
              </div>
            )}

            {/* Phase 6 Post-Resolution CSAT Rating Widget */}
            {canShowCsat && (
                <div className="p-4 rounded-2xl bg-slate-900/90 border border-purple-500/30 max-w-lg mx-auto text-center space-y-3 shadow-xl my-4">
                  <div className="flex items-center justify-center gap-1.5 text-purple-400 font-semibold text-xs">
                    <Sparkles className="w-4 h-4 text-purple-400 shrink-0" />
                    <span>Support Ticket Resolved • How was your experience?</span>
                  </div>

                  {csatSubmitted ? (
                    <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-300 text-xs flex items-center justify-center gap-2">
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                      <span>Thank you for your rating! Your feedback helps us improve.</span>
                    </div>
                  ) : (
                    <form onSubmit={handleSubmitCsat} className="space-y-3">
                      <div className="flex justify-center gap-2">
                        {[1, 2, 3, 4, 5].map((star) => (
                          <button
                            key={star}
                            type="button"
                            onClick={() => setCsatRating(star)}
                            className={`w-9 h-9 rounded-xl flex items-center justify-center text-xs font-bold transition-all ${
                              csatRating >= star
                                ? "bg-amber-400 text-slate-950 shadow-md shadow-amber-400/20 scale-105"
                                : "bg-slate-800 text-slate-400 hover:text-white"
                            }`}
                          >
                            ★ {star}
                          </button>
                        ))}
                      </div>
                      <input
                        type="text"
                        value={csatComment}
                        onChange={(e) => setCsatComment(e.target.value)}
                        placeholder="Optional: share feedback on your support experience..."
                        className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-purple-500"
                      />
                      <button
                        type="submit"
                        disabled={submittingCsat}
                        className="w-full py-2 px-4 rounded-xl bg-purple-600 hover:bg-purple-500 text-white font-medium text-xs shadow-md shadow-purple-600/20 transition-all disabled:opacity-50"
                      >
                        {submittingCsat ? "Submitting..." : "Submit Experience Rating"}
                      </button>
                      {csatError && (
                        <p className="text-xs text-rose-300 bg-rose-500/10 border border-rose-500/20 rounded-lg px-3 py-1.5">
                          {csatError}
                        </p>
                      )}
                    </form>
                  )}
                </div>
              )}

            <div ref={messagesEndRef} />
          </div>

          {/* Input Bar */}
          <div className="p-4 border-t border-slate-800 bg-slate-900/50 backdrop-blur-md shrink-0 space-y-2">
            {sendError && (
              <div className="max-w-4xl mx-auto px-3 py-2 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-300 text-xs flex items-center gap-2">
                <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                <span>{sendError}</span>
              </div>
            )}
            <form onSubmit={handleSendMessage} className="max-w-4xl mx-auto flex items-center gap-2">
              <input
                type="text"
                value={inputContent}
                onChange={(e) => setInputContent(e.target.value)}
                aria-label="Message input"
                placeholder="Type your question (e.g. 'Can I return an opened item?', 'I need an agent')..."
                disabled={sending}
                className="flex-1 bg-slate-950 border border-slate-800 rounded-xl px-4 py-2.5 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition-all disabled:opacity-50"
              />
              <button
                type="submit"
                aria-label="Send message"
                disabled={sending || !inputContent.trim()}
                className="p-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white shadow-lg shadow-indigo-600/30 transition-all disabled:opacity-40 disabled:hover:bg-indigo-600"
              >
                <Send className="w-4 h-4" />
              </button>
            </form>
          </div>
        </section>
      </div>
    </div>
  );
}
