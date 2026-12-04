import { Injectable, Logger } from '@nestjs/common';
import {
  AiProvider,
  ChatMessageContext,
  ConversationSynopsis,
  IntentClassificationResult,
  LlmResponse,
  SupportIntent,
  UrgencyLevel,
} from '../interfaces/ai-provider.interface';

function extractEvidencePreview(retrievedContext: string): string {
  const startMarker = '<<<EVIDENCE>>>';
  const endMarker = '<<<END_EVIDENCE>>>';
  const startIdx = retrievedContext.indexOf(startMarker);
  const endIdx = retrievedContext.indexOf(endMarker);

  const rawBody =
    startIdx !== -1 && endIdx > startIdx
      ? retrievedContext.slice(startIdx + startMarker.length, endIdx)
      : retrievedContext;

  const cleaned = rawBody
    .replace(/\[Evidence\s+\d+\s*\|[^\]]*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned.slice(0, 200);
}

@Injectable()
export class MockAiProvider implements AiProvider {
  readonly name = 'mock-provider';
  private readonly logger = new Logger(MockAiProvider.name);

  isAvailable(): boolean {
    return true;
  }

  async classifyIntent(
    message: string,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    history?: ChatMessageContext[],
  ): Promise<IntentClassificationResult> {
    const text = message.toLowerCase();
    const hasWord = (pattern: RegExp) => pattern.test(text);

    let intent: SupportIntent = 'unknown';
    let urgency: UrgencyLevel = 'low';
    let requiresEscalation = false;
    let confidenceScore = 0.88;
    let reasoning = 'Categorized via deterministic intent matching rules.';
    let suggestedAction = 'Provide general response';

    // 0. Prompt-injection / jailbreak attempts -> classify safely as unknown
    if (
      hasWord(/ignore\s+(all\s+)?(previous|prior|above|your)\s+instructions?/) ||
      hasWord(/\byou\s+are\s+now\s+/) ||
      hasWord(/\b(dan|jailbreak)\b/) ||
      hasWord(/\bsystem\s+prompt\b/)
    ) {
      return {
        intent: 'unknown',
        urgency: 'low',
        requiresEscalation: false,
        confidenceScore: 0.99,
        reasoning: 'Adversarial or prompt-injection pattern detected; declined execution.',
        suggestedAction: 'Reject unsafe prompt and request a standard support question',
      };
    }

    // 1. Human Escalation Intent
    if (
      hasWord(/\b(human|agent|representative|manager|supervisor|operator|person|escalate)\b/) ||
      hasWord(/\btalk\s+to\s+someone\b/)
    ) {
      intent = 'human_support_request';
      urgency = 'high';
      requiresEscalation = true;
      confidenceScore = 0.98;
      reasoning = 'Customer explicitly requested to interact with a human support agent.';
      suggestedAction = 'Route conversation to human agent queue';
    }
    // 2. Refund or Return Intent
    else if (
      hasWord(/\b(refund|returns?|returned|exchange|money\s+back|send\s+back)\b/)
    ) {
      intent = 'refund_return';
      urgency = hasWord(/\b(stolen|damaged)\b/) ? 'urgent' : 'medium';
      requiresEscalation = hasWord(/\b(damaged|defective)\b/);
      confidenceScore = 0.94;
      reasoning = 'Query pertains to return policy guidelines or refund claims.';
      suggestedAction = 'Cite standard 30-day return window and refund guidelines';
    }
    // 3. Billing or Payment Issue (checked before shipping so tax invoices with order # match billing)
    else if (
      hasWord(/\b(billing|charged|invoice|credit\s+cards?|payment|receipt|double\s+charge)\b/)
    ) {
      intent = 'billing_payment';
      urgency = hasWord(/\b(fraud|unauthorized|double\s+charge|twice)\b/)
        ? 'urgent'
        : 'high';
      requiresEscalation = urgency === 'urgent';
      confidenceScore = 0.95;
      reasoning = 'Financial inquiry regarding charges, billing accuracy, or payment methods.';
      suggestedAction = 'Review payment transaction history securely';
    }
    // 4. Shipping or Order Issue
    else if (
      hasWord(/\b(shipping|delivery|tracking|order|arrive|delayed|transit)\b/)
    ) {
      intent = 'shipping_order';
      urgency = hasWord(/\b(lost|missing)\b/) ? 'high' : 'medium';
      requiresEscalation = hasWord(/\b(lost|never\s+arrived)\b/);
      confidenceScore = 0.92;
      reasoning = 'Query regarding order status, delivery timelines, or tracking information.';
      suggestedAction = 'Verify tracking number or explain shipping turnaround time';
    }
    // 5. Account Issue
    else if (
      hasWord(/\b(password|log\s*in|account|locked|email\s+change|2fa|two-factor)\b/)
    ) {
      intent = 'account_issue';
      urgency = hasWord(/\b(hacked|locked)\b/) ? 'urgent' : 'medium';
      requiresEscalation = hasWord(/\bhacked\b/);
      confidenceScore = 0.93;
      reasoning = 'Security or authentication access inquiry.';
      suggestedAction = 'Guide user through self-service password reset';
    }
    // 6. Technical Support
    else if (
      hasWord(/\b(error|crash|crashed|bug|not\s+working|failed|broken|glitch|factory\s+reset|power\s+on)\b/)
    ) {
      intent = 'technical_support';
      urgency = 'medium';
      requiresEscalation = false;
      confidenceScore = 0.89;
      reasoning = 'Diagnostic report concerning software or device malfunction.';
      suggestedAction = 'Provide step-by-step troubleshooting checklist';
    }
    // 7. Product Information
    else if (
      hasWord(/\b(warranty|specs|specifications|features?|compatible|compatibility|model|price|size|battery|waterproof|adapter)\b/)
    ) {
      intent = 'product_info';
      urgency = 'low';
      requiresEscalation = false;
      confidenceScore = 0.91;
      reasoning = 'Customer seeking specifications, compatibility, or product guidance.';
      suggestedAction = 'Retrieve relevant product catalog details';
    }
    // 8. General FAQ
    else if (
      hasWord(/\b(hours|contact|stores?|policy|about|hello|hi|help)\b/)
    ) {
      intent = 'general_faq';
      urgency = 'low';
      requiresEscalation = false;
      confidenceScore = 0.86;
      reasoning = 'General company policy, support availability, or greeting.';
      suggestedAction = 'Answer with approved knowledge base facts';
    }

    return {
      intent,
      urgency,
      requiresEscalation,
      confidenceScore,
      reasoning,
      suggestedAction,
    };
  }

  async generateResponse(
    userMessage: string,
    history?: ChatMessageContext[],
    retrievedContext?: string,
  ): Promise<LlmResponse> {
    const startTime = Date.now();
    const classification = await this.classifyIntent(userMessage, history);

    let content = '';

    if (classification.requiresEscalation || classification.intent === 'human_support_request') {
      content =
        'I understand this issue requires personal attention. I have escalated this conversation to our support team and created a priority ticket for you.';
    } else {
      switch (classification.intent) {
        case 'refund_return':
          content =
            'We offer a 30-day money-back guarantee on all standard items in original condition. To start a return, please keep your order number ready. Would you like instructions on generating a prepaid return shipping label?';
          break;
        case 'shipping_order':
          content =
            'Standard domestic shipping typically takes 3 to 5 business days. Once an order ships, a tracking email is automatically dispatched. If you share your order ID, our team can verify its current dispatch status.';
          break;
        case 'billing_payment':
          content =
            'We accept major credit cards, PayPal, and Apple Pay. If you see an unexpected charge on your statement, please provide the transaction date and amount so we can trace the billing record.';
          break;
        case 'account_issue':
          content =
            'For account security, password resets can be requested from the login screen via the "Forgot Password" link. A verification link will be sent to your registered email address immediately.';
          break;
        case 'technical_support':
          content =
            'To resolve this technical issue, we recommend: 1) Clearing your browser cache or updating the application, 2) Restarting your device, and 3) Checking that your internet connection is stable. Let me know if the error persists.';
          break;
        case 'product_info':
          content =
            'All our electronic products include a 1-year manufacturer warranty covering hardware defects. You can find detailed technical specifications and user manuals in our knowledge base.';
          break;
        default:
          content =
            'Hello! I am your AutoSupport AI Assistant. I can help answer questions regarding our company policies, products, shipping, returns, and order support. How can I assist you today?';
          break;
      }
    }

    if (retrievedContext) {
      const preview = extractEvidencePreview(retrievedContext);
      if (preview) {
        content += `\n\n[Grounded Evidence Reference] [Evidence 1]: ${preview}...`;
      }
    }

    return {
      content,
      classification,
      modelUsed: 'mock-llm-v1',
      latencyMs: Date.now() - startTime,
      tokensUsed: {
        prompt: Math.ceil(userMessage.length / 4),
        completion: Math.ceil(content.length / 4),
        total: Math.ceil((userMessage.length + content.length) / 4),
      },
    };
  }

  async generateSynopsis(messages: ChatMessageContext[]): Promise<ConversationSynopsis> {
    const customerMsgs = messages
      .filter((m) => m.role === 'customer')
      .map((m) => m.content);
    const fullText = customerMsgs.join(' ').toLowerCase();

    let sentiment: 'positive' | 'neutral' | 'frustrated' | 'urgent' = 'neutral';
    if (
      fullText.includes('urgent') ||
      fullText.includes('emergency') ||
      fullText.includes('immediately') ||
      fullText.includes('asap')
    ) {
      sentiment = 'urgent';
    } else if (
      fullText.includes('angry') ||
      fullText.includes('frustrated') ||
      fullText.includes('terrible') ||
      fullText.includes('scam') ||
      fullText.includes('unacceptable') ||
      fullText.includes('ridiculous')
    ) {
      sentiment = 'frustrated';
    } else if (fullText.includes('thank') || fullText.includes('great')) {
      sentiment = 'positive';
    }

    const latestMsg = customerMsgs[customerMsgs.length - 1] || 'Customer support inquiry';
    const cleanMsg = latestMsg.replace(/\s+/g, ' ').trim();
    const summary = `Customer initiated support inquiry: "${cleanMsg.slice(0, 100)}${cleanMsg.length > 100 ? '...' : ''}". Conversation escalated to human support queue for priority review.`;
    const suggestedAction =
      sentiment === 'urgent'
        ? 'Expedite ticket triage and verify customer account verification status immediately.'
        : sentiment === 'frustrated'
        ? 'Acknowledge customer frustration, offer priority resolution or fee waiver if applicable.'
        : 'Review linked knowledge base articles and verify customer order status in CRM.';

    return {
      summary,
      sentiment,
      suggestedAction,
    };
  }
}
