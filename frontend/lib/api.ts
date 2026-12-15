// Frontend API client for communicating with NestJS backend

export const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000/api";
export const SWAGGER_DOCS_URL = `${API_BASE.replace(/\/+$/, "")}/docs`;

export interface User {
  id: string;
  name: string;
  email: string;
  role: "CUSTOMER" | "AGENT" | "ADMIN";
  createdAt: string;
}

export interface AuthResponse {
  message: string;
  user: User;
}

export interface Feedback {
  id: string;
  messageId: string;
  rating: number;
  comment: string | null;
  createdAt: string;
}

export interface MessageMetadata {
  classification?: {
    intent?: string;
    urgency?: string;
    requiresEscalation?: boolean;
    confidenceScore?: number;
    reasoning?: string;
    suggestedAction?: string;
  };
  modelUsed?: string;
  latencyMs?: number;
  tokensUsed?: { prompt: number; completion: number; total: number } | number | null;
  retrievedChunkCount?: number;
  blocked?: boolean;
  escalated?: boolean;
  intent?: string;
  [key: string]: unknown;
}

export interface Message {
  id: string;
  conversationId: string;
  sender: "CUSTOMER" | "AI" | "AGENT" | "SYSTEM";
  content: string;
  metadata?: MessageMetadata | null;
  createdAt: string;
  sources?: MessageSource[];
  feedback?: Feedback | null;
}

export interface Conversation {
  id: string;
  customerId: string;
  status: "ACTIVE" | "WAITING_AGENT" | "RESOLVED";
  createdAt: string;
  updatedAt: string;
  customer?: { id: string; name: string; email: string };
  messages?: Message[];
  tickets?: Ticket[];
  _count?: { messages: number; tickets: number };
}

export interface Ticket {
  id: string;
  conversationId?: string | null;
  customerId: string;
  assignedAgentId?: string | null;
  subject: string;
  description: string;
  category: string;
  priority: "LOW" | "MEDIUM" | "HIGH" | "URGENT";
  status: "OPEN" | "IN_PROGRESS" | "WAITING_FOR_CUSTOMER" | "RESOLVED";
  conversationSummary?: string | null;
  resolutionNotes?: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string | null;
  customer?: { id: string; name: string; email: string } | null;
  assignedAgent?: { id: string; name: string; email: string } | null;
  conversation?: { id: string; status: string; messages?: Message[] } | null;
}

const AUTH_REFRESH_EXCLUDED_ENDPOINTS = new Set([
  "/auth/login",
  "/auth/register",
  "/auth/refresh",
  "/auth/logout",
]);

let refreshInFlightPromise: Promise<boolean> | null = null;
let onUnauthorizedCallback: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorizedCallback = handler;
}

function readCsrfCookie(): string | null {
  if (typeof document === "undefined" || !document.cookie) {
    return null;
  }
  const match = document.cookie
    .split("; ")
    .find((row) => row.startsWith("csrf_token="));
  return match ? decodeURIComponent(match.slice("csrf_token=".length)) : null;
}

function buildCsrfHeaders(method?: string): Record<string, string> {
  const upper = (method || "GET").toUpperCase();
  if (upper === "GET" || upper === "HEAD" || upper === "OPTIONS") {
    return {};
  }
  const csrfToken = readCsrfCookie();
  return csrfToken ? { "X-CSRF-Token": csrfToken } : {};
}

async function performSingleFlightRefresh(): Promise<boolean> {
  if (refreshInFlightPromise) {
    return refreshInFlightPromise;
  }

  refreshInFlightPromise = (async () => {
    try {
      const response = await fetch(`${API_BASE}/auth/refresh`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...buildCsrfHeaders("POST"),
        },
        credentials: "include",
      });
      return response.ok;
    } catch {
      return false;
    } finally {
      refreshInFlightPromise = null;
    }
  })();

  return refreshInFlightPromise;
}

async function fetchWithAutoRefresh(
  endpoint: string,
  initFactory: () => RequestInit,
): Promise<Response> {
  const execute = () => {
    const init = initFactory();
    const csrfHeaders = buildCsrfHeaders(init.method);
    return fetch(`${API_BASE}${endpoint}`, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string> | undefined),
        ...csrfHeaders,
      },
      credentials: "include",
    });
  };

  let response = await execute();

  if (
    response.status === 401 &&
    !AUTH_REFRESH_EXCLUDED_ENDPOINTS.has(endpoint.split("?")[0])
  ) {
    const refreshed = await performSingleFlightRefresh();
    if (refreshed) {
      response = await execute();
    } else if (onUnauthorizedCallback) {
      onUnauthorizedCallback();
    }
  }

  return response;
}

export async function apiFetch<T>(
  endpoint: string,
  options: RequestInit = {},
): Promise<T> {
  const response = await fetchWithAutoRefresh(endpoint, () => ({
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers as Record<string, string>),
    },
  }));

  const data = await response.json().catch(() => null);

  if (!response.ok) {
    const errorMessage =
      (data && data.error) ||
      (data && data.message) ||
      `Request failed with status ${response.status}`;
    throw new Error(typeof errorMessage === "string" ? errorMessage : JSON.stringify(errorMessage));
  }

  return data as T;
}

export const authApi = {
  register: (payload: { name: string; email: string; password: string }) =>
    apiFetch<AuthResponse>("/auth/register", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  login: (payload: { email: string; password: string }) =>
    apiFetch<AuthResponse>("/auth/login", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  refresh: () =>
    apiFetch<AuthResponse>("/auth/refresh", {
      method: "POST",
    }),

  logout: () =>
    apiFetch<{ message: string }>("/auth/logout", {
      method: "POST",
    }),

  getProfile: () => apiFetch<User>("/auth/me"),

  testAdminOnly: () => apiFetch<{ message: string; user: User }>("/auth/admin-only-test"),

  testAgentOnly: () => apiFetch<{ message: string; user: User }>("/auth/agent-only-test"),
};

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

export interface PaginatedResponse<T> {
  data: T[];
  meta: PaginationMeta;
}

function appendPaginationParams(params: URLSearchParams, page?: number, limit?: number) {
  if (typeof page === "number" && page >= 1) params.append("page", String(page));
  if (typeof limit === "number" && limit >= 1) params.append("limit", String(limit));
}

export const conversationsApi = {
  create: (initialMessage?: string) =>
    apiFetch<Conversation>("/conversations", {
      method: "POST",
      body: JSON.stringify({ initialMessage }),
    }),

  getAll: (page?: number, limit?: number) => {
    const params = new URLSearchParams();
    appendPaginationParams(params, page, limit);
    const query = params.toString() ? `?${params.toString()}` : "";
    return apiFetch<PaginatedResponse<Conversation>>(`/conversations${query}`);
  },

  getById: (id: string) => apiFetch<Conversation>(`/conversations/${id}`),

  getMessages: (id: string) => apiFetch<Message[]>(`/conversations/${id}/messages`),

  sendMessage: (id: string, content: string) =>
    apiFetch<Message[]>(`/conversations/${id}/messages`, {
      method: "POST",
      body: JSON.stringify({ content }),
    }),
};

export const ticketsApi = {
  create: (payload: {
    conversationId?: string;
    subject: string;
    description: string;
    category?: string;
    priority?: "LOW" | "MEDIUM" | "HIGH" | "URGENT";
  }) =>
    apiFetch<Ticket>("/tickets", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  getAll: (status?: string, priority?: string, page?: number, limit?: number) => {
    const params = new URLSearchParams();
    if (status) params.append("status", status);
    if (priority) params.append("priority", priority);
    appendPaginationParams(params, page, limit);
    const query = params.toString() ? `?${params.toString()}` : "";
    return apiFetch<PaginatedResponse<Ticket>>(`/tickets${query}`);
  },

  getById: (id: string) => apiFetch<Ticket>(`/tickets/${id}`),

  update: (
    id: string,
    payload: {
      status?: "OPEN" | "IN_PROGRESS" | "WAITING_FOR_CUSTOMER" | "RESOLVED";
      priority?: "LOW" | "MEDIUM" | "HIGH" | "URGENT";
      assignedAgentId?: string;
      resolutionNotes?: string;
      conversationSummary?: string;
    },
  ) =>
    apiFetch<Ticket>(`/tickets/${id}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),

  claim: (id: string) =>
    apiFetch<Ticket>(`/tickets/${id}/claim`, {
      method: "PATCH",
    }),

  reply: (id: string, content: string) =>
    apiFetch<Ticket>(`/tickets/${id}/reply`, {
      method: "POST",
      body: JSON.stringify({ content }),
    }),

  resolve: (id: string, resolutionNotes: string) =>
    apiFetch<Ticket>(`/tickets/${id}/resolve`, {
      method: "POST",
      body: JSON.stringify({ resolutionNotes }),
    }),

  submitFeedback: (id: string, rating: number, comment?: string) =>
    apiFetch<Feedback>(`/tickets/${id}/feedback`, {
      method: "POST",
      body: JSON.stringify({ rating, comment }),
    }),
};

export const aiApi = {
  getProviderInfo: () =>
    apiFetch<{
      activeProvider: string;
      supportedIntents: string[];
      timestamp: string;
    }>("/ai/provider-info"),

  classify: (message: string, conversationId?: string) =>
    apiFetch<{
      query: string;
      classification: {
        intent: string;
        urgency: string;
        requiresEscalation: boolean;
        confidenceScore: number;
        reasoning: string;
        suggestedAction?: string;
      };
      provider: string;
      evaluatedAt: string;
    }>("/ai/classify", {
      method: "POST",
      body: JSON.stringify({ message, conversationId }),
    }),
};

export interface MessageSource {
  id: string;
  messageId: string;
  documentChunkId: string;
  relevanceScore?: number;
  documentChunk?: {
    content: string;
    pageNumber?: number;
    document?: {
      title: string;
      originalFilename: string;
    };
  };
}

export interface DocumentChunk {
  id: string;
  documentId: string;
  chunkIndex: number;
  content: string;
  pageNumber?: number;
  tokenCount?: number;
  createdAt: string;
}

export interface KnowledgeDocument {
  id: string;
  title: string;
  originalFilename: string;
  filePath: string; // Bug #6 fix: backend returns filePath, not fileType/fileSizeBytes
  processingStatus: "PENDING" | "PROCESSING" | "COMPLETED" | "FAILED"; // Bug #6 fix: correct field name & enum values
  processingError?: string;
  createdBy: string; // Bug #6 fix: backend uses createdBy, not uploadedById
  createdAt: string;
  updatedAt: string;
  creator?: { id: string; name: string; email: string };
  chunks?: DocumentChunk[];
  _count?: { chunks: number };
}

export interface SearchResultChunk {
  id: string;
  documentId: string;
  chunkIndex: number;
  pageNumber?: number;
  content: string;
  similarityScore: number; // Bug #7 fix: backend returns similarityScore, not similarity
  documentTitle: string;
  originalFilename: string; // Bug #7 fix: backend also returns this field
}

export const knowledgeApi = {
  upload: async (file: File, title: string): Promise<KnowledgeDocument> => {
    const formData = new FormData();
    formData.append("file", file);
    formData.append("title", title);

    const response = await fetchWithAutoRefresh("/knowledge/documents", () => ({
      method: "POST",
      body: formData,
    }));

    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const errorMessage =
        (data && data.error) ||
        (data && data.message) ||
        `Upload failed with status ${response.status}`;
      throw new Error(typeof errorMessage === "string" ? errorMessage : JSON.stringify(errorMessage));
    }
    return data as KnowledgeDocument;
  },

  getAll: (page?: number, limit?: number) => {
    const params = new URLSearchParams();
    appendPaginationParams(params, page, limit);
    const query = params.toString() ? `?${params.toString()}` : "";
    return apiFetch<PaginatedResponse<KnowledgeDocument>>(`/knowledge/documents${query}`);
  },

  getById: (id: string) => apiFetch<KnowledgeDocument>(`/knowledge/documents/${id}`),

  delete: (id: string) =>
    apiFetch<{ message: string }>(`/knowledge/documents/${id}`, { // Bug #8 fix: backend returns { message } only, no deletedId
      method: "DELETE",
    }),

  search: (query: string, limit: number = 3, threshold: number = 0.5) =>
    apiFetch<SearchResultChunk[]>("/knowledge/search", {
      method: "POST",
      body: JSON.stringify({ query, limit, threshold }),
    }),
};

export interface AnalyticsOverview {
  summary: {
    totalConversations: number;
    totalMessages: number;
    totalTickets: number;
    openTickets: number;
    inProgressTickets: number;
    resolvedTickets: number;
    containmentRatePercentage: number;
    escalationRatePercentage: number;
    avgResolutionTimeMinutes: number;
  };
  csat: {
    averageRating: number | null;
    totalRatings: number;
    distribution: {
      star1: number;
      star2: number;
      star3: number;
      star4: number;
      star5: number;
    };
  };
  intentBreakdown: {
    intent: string;
    label: string;
    count: number;
    percentage: number;
  }[];
  recentEscalations: {
    id: string;
    subject: string;
    priority: string;
    status: string;
    customerName: string;
    customerEmail: string;
    createdAt: string;
    resolvedAt: string | null;
    durationMinutes: number | null;
    conversationSummary: string | null;
  }[];
}

export const analyticsApi = {
  getOverview: () => apiFetch<AnalyticsOverview>("/analytics/overview"),
};

export interface RealtimeStreamOptions {
  url: string;
  events: Record<string, (event: MessageEvent<string>) => void>;
  onReconnected?: () => void;
}

export function subscribeRealtimeStream(options: RealtimeStreamOptions): () => void {
  if (typeof EventSource === "undefined") {
    return () => undefined;
  }

  let closed = false;
  let currentSource: EventSource | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let retryCount = 0;
  let hasConnectedBefore = false;

  const cleanupSource = () => {
    if (!currentSource) {
      return;
    }
    for (const [eventName, handler] of Object.entries(options.events)) {
      currentSource.removeEventListener(eventName, handler as EventListener);
    }
    currentSource.onopen = null;
    currentSource.onerror = null;
    currentSource.close();
    currentSource = null;
  };

  const scheduleReconnect = async () => {
    if (closed || reconnectTimer) {
      return;
    }
    cleanupSource();

    const refreshed = await performSingleFlightRefresh();
    if (closed) {
      return;
    }

    if (!refreshed && retryCount >= 3) {
      onUnauthorizedCallback?.();
      return;
    }

    const delayMs = refreshed
      ? Math.min(1000 * Math.pow(2, retryCount), 15000)
      : Math.min(2000 * Math.pow(2, retryCount), 30000);
    retryCount += 1;

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!closed) {
        connect();
      }
    }, delayMs);
  };

  const connect = () => {
    if (closed) {
      return;
    }
    cleanupSource();

    const source = new EventSource(options.url, { withCredentials: true });
    currentSource = source;

    for (const [eventName, handler] of Object.entries(options.events)) {
      source.addEventListener(eventName, handler as EventListener);
    }

    source.onopen = () => {
      const isReconnect = hasConnectedBefore;
      hasConnectedBefore = true;
      retryCount = 0;
      if (isReconnect) {
        options.onReconnected?.();
      }
    };

    source.onerror = () => {
      if (closed) {
        return;
      }
      void scheduleReconnect();
    };
  };

  connect();

  return () => {
    closed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    cleanupSource();
  };
}

export const realtimeApi = {
  conversationStreamUrl: (conversationId: string) =>
    `${API_BASE}/realtime/conversations/${encodeURIComponent(conversationId)}/stream`,
  ticketsStreamUrl: () => `${API_BASE}/realtime/tickets/stream`,
};

export interface EvaluationTestCase {
  id: string;
  query: string;
  expectedIntent: string;
  expectedUrgency: string;
  expectedRequiresEscalation: boolean;
  category: string;
  notes: string;
}

export interface TestCaseResult {
  id: string;
  query: string;
  category: string;
  expectedIntent: string;
  predictedIntent: string;
  expectedRequiresEscalation: boolean;
  predictedRequiresEscalation: boolean;
  confidenceScore: number;
  latencyMs: number;
  passed: boolean;
  failureReason?: string;
}

export interface EvaluationReport {
  summary: {
    totalTestCases: number;
    passedCases: number;
    failedCases: number;
    overallAccuracyPercentage: number;
    escalationRecallPercentage: number;
    escalationPrecisionPercentage?: number;
    falsePositiveEscalations?: number;
    averageLatencyMs: number;
    evaluatedProvider: string;
    evaluatedAt: string;
  };
  categoryBreakdown: {
    category: string;
    total: number;
    passed: number;
    accuracyPercentage: number;
  }[];
  detailedResults: TestCaseResult[];
}

export const evalApi = {
  getDataset: () => apiFetch<EvaluationTestCase[]>("/ai/eval/dataset"),
  runEvaluation: () =>
    apiFetch<EvaluationReport>("/ai/eval/run", {
      method: "POST",
    }),
};



