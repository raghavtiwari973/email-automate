const { renderSapconEmail } = require('./template_renderer');
const { generateText } = require('./ai_provider');
const { getKnowledgeContext } = require('./web_knowledge');
const { getMailTrainingContext, ensureTrainingLoaded } = require('./training_knowledge');
const { htmlToEditableText } = require('./reply_formatter');

// Every draft uses a different opening angle so no two mails read the same.
const OPENING_ANGLES = [
  'Start from the customer application problem, then introduce the product as the answer.',
  'Start directly with the specific product recommendation for their process.',
  'Start with one short practical question about their process conditions, then give the product fit.',
  'Start by acknowledging their plant/application, then mention one concrete benefit (reliability, dust immunity, no moving parts, or easy 4-20mA/PLC output).',
  'Start with SAPCON experience (40+ years, 90,000+ installations) tied clearly to their application.',
  'Start with maintenance savings and failure avoidance in their application.',
  'Start reference-style: SAPCON instruments already working in similar plants and processes.',
  'Start with suitability for their conditions (temperature, pressure, hazardous area, hygiene), then the product.',
];

function pickOpeningAngle() {
  return OPENING_ANGLES[Math.floor(Math.random() * OPENING_ANGLES.length)];
}

function stableIndex(text, modulo) {
  let sum = 0;
  const value = String(text || '');
  for (let i = 0; i < value.length; i += 1) sum += value.charCodeAt(i) * (i + 1);
  return modulo ? Math.abs(sum) % modulo : Math.abs(sum);
}

class MailAgent {

  heuristicFallback(customerDemand, contactPerson, companyName) {
    const demandLower = (customerDemand || '').toLowerCase();
    let product = 'Radar Level Transmitter';
    let appNote = 'Solids-Liquid Level Applications';
    let pitch =
      'Our SLK series radar level transmitter provides continuous non-contact level measurement with millimeter-precision, resilient against process dust and vapor.';

    if (demandLower.includes('switch') || demandLower.includes('sla') || demandLower.includes('admittance')) {
      product = 'RF Admittance Level Switch';
      appNote = 'Slurry & Build-up Immunity';
      pitch =
        'Our SLA series RF admittance switch features patented coat-guard circuitry preventing false switching from sticky material buildup on probes.';
    } else if (demandLower.includes('fork') || demandLower.includes('elixir')) {
      product = 'Vibrating Fork (Elixir)';
      appNote = 'Liquid Level Switching';
      pitch =
        'Our Elixir vibrating fork level switch delivers fail-safe high/low level detection with no moving parts and universal 4-20mA/relay output.';
    } else if (demandLower.includes('fuel') || demandLower.includes('capvel') || demandLower.includes('diesel')) {
      product = 'Capvel-FUEL Level Transmitter';
      appNote = 'Turbulence Damped Fuel Monitoring';
      pitch =
        'Capvel-FUEL is engineered for fuel tank and generator monitoring, featuring internal slosh-damping and precision RS485 telemetry.';
    } else if (demandLower.includes('flow') || demandLower.includes('mprof') || demandLower.includes('channel')) {
      product = 'MPROF Open Channel Flow Meter';
      appNote = 'ETP/STP Industrial Effluent Measurement';
      pitch =
        'MPROF open-channel ultrasonic flow transmitter accurately calculates volumetric discharge in flumes and weirs with totalizer memory.';
    } else if (demandLower.includes('speed') || demandLower.includes('sms') || demandLower.includes('conveyor')) {
      product = 'Speed Monitoring System (SMS)';
      appNote = 'Conveyor Slip & Zero Speed Protection';
      pitch =
        'SMS provides reliable speed sensing, belt slip detection, and zero-speed interlocking to prevent catastrophic mechanical failure on conveyor drives.';
    }

    const greetingName = contactPerson || companyName || 'Technical Team';
    const subjectTemplates = [
      `Level & Process Instrumentation for ${companyName} | SAPCON`,
      `${product} for ${companyName} - SAPCON`,
      `Instrumentation enquiry for ${companyName}`,
      `Technical solution for ${appNote} - SAPCON`,
    ];
    const subject = subjectTemplates[stableIndex(`${companyName}|${customerDemand}`, subjectTemplates.length)];
    return {
      subject,
      product_name: product,
      application_note: appNote,
      personalized_pitch: pitch,
      recipient_salutation: greetingName,
      include_flyer: false,
    };
  }

  async generateColdEmail(leadData, senderProfile) {
    await ensureTrainingLoaded();
    const companyName = leadData.company_name || 'Valued Client';
    const contactPerson = leadData.contact_person || '';
    const customerDemand =
      leadData.demand || leadData.requirement || 'Industrial process control and level measurement requirements';
    const prospectEmail = leadData.email || '';

    const prompt = `
You are a senior sales engineer at SAPCON Instruments Pvt. Ltd. (Indore, India).
You are writing a direct 1-to-1 business communication to ${contactPerson || 'the Plant Engineering & Procurement Team'} at ${companyName}.

CRITICAL STYLE INSTRUCTION:
The recipient must feel this email was personally hand-typed by a senior human sales engineer who deeply understands industrial processes.
ABSOLUTELY AVOID robotic AI patterns, pompous adjectives, or synthetic marketing hype:
- DO NOT use words like: "cutting-edge", "game-changer", "revolutionary", "delve", "pinnacle", "beacon", "testament", "seamless synergy", "transform your operations".
- Write naturally, crisp, respectful, and technically precise, like an experienced Indian instrumentation engineer speaking to plant managers.
- Keep the language SIMPLE and easy to understand: short sentences, plain English, no heavy jargon unless the customer used it first.
- Make this draft FRESH: vary the opening line, subject pattern and sentence structure - never start with the same words as a previous mail.
- For THIS mail use this opening angle: ${pickOpeningAngle()}

### PROSPECT APPLICATION & DETAILS:
- Prospect Company: ${companyName}
- Contact / Addressed To: ${contactPerson || 'Plant Engineering & Technical Team'}
- Requirement / Application Challenge: ${customerDemand}
- Target Email: ${prospectEmail}

### SENDER CONTEXT & PRODUCT FIT:
- Company: SAPCON Instruments Pvt. Ltd. (Indore, MP) – 40+ years in industrial level & process control instrumentation.
- Select the exact suitable product:
  * Radar Level Transmitter (SLK) for continuous silo/tank non-contact measurement in dusty/hot solids & liquids.
  * RF Admittance Level Switch (SLA) for material coating/buildup immunity in fly ash, cement, coal, viscous slurry.
  * Capvel-FUEL for diesel generator sets, fleet, and fuel tanks with turbulence damping.
  * Vibrating Fork (Elixir) for clean liquids, pharma/food, PESO flameproof.
  * MPROF for open channel STP/ETP flow calculation.
  * Speed Monitoring System (SMS) for conveyor slip and zero-speed protection.
  * Vibrating Rod / Rotating Paddle for bulk grain, plastic granules, and dry solids.

### SAPCON WEBSITE KNOWLEDGE (accurate company info; do not invent facts):
${getKnowledgeContext(3500) || '(Website knowledge not scraped yet - rely on the company profile above.)'}

### SALES TEAM BRIEF & PDF TRAINING (highest priority - follow the brief for style and use PDF facts; do not invent specifications):
${getMailTrainingContext(`${customerDemand} ${companyName}`, 4000) || '(No brief or trained PDFs yet - use the website knowledge above.)'}

### TASK:
1. Select the single right product for their demand.
2. Provide exact Product Name & practical Application Note.
3. Write a warm, human, 2-3 sentence personalized technical note:
   - Acknowledge their specific process/application.
   - Mention why this specific model fits their conditions reliably (e.g. high dust immunity, no-moving-parts, or 4-20mA PLC compatibility).
   - Offer to share technical drawings, sizing recommendations, or schedule a quick technical briefing.
4. Craft an authentic, human subject line (e.g. "Level instrumentation enquiry for ${companyName}" or "Technical details: Radar Level Transmitter for ${companyName}").
5. Decide if a visual product diagram/flyer is relevant (true or false).

### OUTPUT FORMAT:
Respond strictly with valid JSON:
{
  "subject": "Authentic, human subject line",
  "product_name": "Radar Level Transmitter",
  "application_note": "Solids-Liquid Level Applications",
  "personalized_pitch": "2-3 crisp, natural, human technical sentences without buzzwords.",
  "recipient_salutation": "${contactPerson || companyName}",
  "include_flyer": false
}
Do NOT output markdown backticks or commentary outside JSON.
`;

    let parsed = await this._generateJson(prompt, { temperature: 0.75 });

    if (!parsed) {
      parsed = this.heuristicFallback(customerDemand, contactPerson, companyName);
    }

    const productName = parsed.product_name || 'Radar Level Transmitter';
    const applicationNote = parsed.application_note || 'Solids-Liquid Applications';
    const personalizedPitch = parsed.personalized_pitch || '';
    const salutationName = parsed.recipient_salutation || contactPerson || companyName;
    const subject = parsed.subject || `Level & Process Instrumentation for ${companyName} | SAPCON`;
    const includeFlyer = parsed.include_flyer === true || parsed.include_flyer === 'true';

    const htmlBody = renderSapconEmail({
      recipientName: salutationName,
      productName,
      applicationNote,
      personalizedPitch,
      senderInfo: senderProfile,
      includeFlyer,
      productImageRel: 'images/image2.png',
      logoImageRel: 'images/image1.png',
      forEmailCid: false,
    });

    return {
      subject,
      body: htmlBody,
      product_name: productName,
      application_note: applicationNote,
      personalized_pitch: personalizedPitch,
    };
  }

  /** Shared helper: ask the configured AI provider for strict JSON. */
  async _generateJson(prompt, options = {}) {
    let text;
    try {
      text = await generateText(prompt, options);
    } catch (err) {
      console.warn('AI generation warning:', err.message);
      return null;
    }
    if (!text) return null;

    if (text.includes('```json')) {
      text = text.split('```json')[1].split('```')[0].trim();
    } else if (text.includes('```')) {
      text = text.split('```')[1].split('```')[0].trim();
    }
    try {
      return JSON.parse(text);
    } catch (err) {
      console.warn('AI returned non-JSON output:', err.message);
      return null;
    }
  }

  /** Decide whether an incoming mail needs a reply (internal/CC aware). */
  async decideReplyNeed(incomingEmail, senderProfile = {}, context = {}) {
    const ownAddress = context.ownAddress || senderProfile.sender_email || '';
    const isInternal = Boolean(context.isInternal);
    const isCc = Boolean(context.isCc);

    const prompt = `
You are the mail assistant for ${senderProfile.sender_name || 'the SAPCON sales team'} at SAPCON Instruments Pvt. Ltd.
Decide whether this email needs a reply from us BEFORE any reply is drafted.

From: ${incomingEmail.from || ''}
To: ${incomingEmail.to || ''}
Cc: ${incomingEmail.cc || ''}
Subject: ${incomingEmail.subject || ''}
Body:
${String(incomingEmail.body || '').slice(0, 3000)}

Context:
- Our address is ${ownAddress || '(unknown)'}.
- The sender is ${isInternal ? 'an internal colleague from sapcon.in' : 'an external company or person'}.
- We are ${isCc ? 'only in CC (not the direct recipient)' : 'a direct recipient (To)'}.

Decision rules:
1. Internal mail (sapcon.in):
   - If we are only in CC and the mail does not ask us a question or request an action from us, do NOT reply.
   - If it asks us something or needs action from us, reply.
   - Purely informational mail (reports, FYI, forwards) does NOT need a reply.
2. External mail: reply with the best possible answer.
3. Never reply just to acknowledge.

Respond strictly with valid JSON:
{ "should_reply": true, "asked_question": true, "reason": "short reason" }
Do NOT output markdown backticks or commentary outside JSON.
`;

    const parsed = await this._generateJson(prompt);
    if (parsed && typeof parsed.should_reply !== 'undefined') {
      return {
        should_reply: Boolean(parsed.should_reply),
        internal: isInternal,
        in_cc: isCc,
        asked_question: Boolean(parsed.asked_question),
        reason: parsed.reason || '',
      };
    }

    // Heuristic fallback (no AI provider configured)
    const text = `${incomingEmail.subject || ''} ${incomingEmail.body || ''}`;
    const askedQuestion =
      /\?/.test(text) ||
      /\b(please|kindly|need|required|send|share|confirm|approve|update|check|review|reply|urgent|pending)\b/i.test(text);
    const mentionsUs = ownAddress
      ? text.toLowerCase().includes(ownAddress.toLowerCase()) || /\b(you|your)\b/i.test(text)
      : true;
    const shouldReply = isInternal ? (isCc ? askedQuestion && mentionsUs : askedQuestion) : true;

    return {
      should_reply: shouldReply,
      internal: isInternal,
      in_cc: isCc,
      asked_question: askedQuestion,
      reason: 'heuristic fallback',
    };
  }

  /** Read and understand an incoming email: summary, intent, specs, next step. */
  async understandEmail(incomingEmail, senderProfile = {}) {
    const fromAddr = incomingEmail.from || 'Unknown sender';
    const subject = incomingEmail.subject || '(No Subject)';
    const bodyText = incomingEmail.body || '';

    const prompt = `
You are an expert technical sales analyst at ${senderProfile.company_name || 'SAPCON Instruments Pvt. Ltd.'} (industrial level, flow and speed instrumentation, Indore, India).
Analyze this customer email:
---
From: ${fromAddr}
Subject: ${subject}
Body:
${bodyText.slice(0, 4000)}
---

Understand it and respond strictly with valid JSON:
{
  "summary": "One or two sentence summary of what the customer wants",
  "intent": "inquiry | quotation_request | order | complaint | support | spam | other",
  "urgency": "low | medium | high",
  "customer": { "name": "", "company": "", "email": "" },
  "technical_requirements": ["medium, temperature, pressure, tank height, output, etc. if mentioned"],
  "products_mentioned": ["products or brands the customer named"],
  "sapcon_products_to_pitch": ["best matching SAPCON products (Radar Level Transmitter, RF Admittance Switch, Vibrating Fork, Capvel-FUEL, MPROF, Speed Monitoring, Vibrating Rod, Rotating Paddle)"],
  "questions_to_ask": ["missing technical details we should request"],
  "suggested_action": "What the sales team should do next"
}
Do NOT output markdown backticks or commentary outside JSON.
`;

    const parsed = await this._generateJson(prompt);
    if (parsed) return parsed;

    // Heuristic fallback (no Gemini API key configured)
    const fromEntry = String(fromAddr);
    const emailMatch = fromEntry.match(/[^\s<>"]+@[^\s<>"]+/);
    return {
      summary: (bodyText || subject).replace(/\s+/g, ' ').trim().slice(0, 220) || 'Customer email received.',
      intent: 'inquiry',
      urgency: /urgent|asap|immediately|today/i.test(bodyText + ' ' + subject) ? 'high' : 'medium',
      customer: {
        name: fromEntry.split('<')[0].replace(/"/g, '').trim(),
        company: '',
        email: emailMatch ? emailMatch[0] : '',
      },
      technical_requirements: [],
      products_mentioned: [],
      sapcon_products_to_pitch: [],
      questions_to_ask: ['Could you share the medium, operating temperature and pressure, tank dimensions and required output?'],
      suggested_action: 'Reply requesting process details and recommend the suitable SAPCON instrument.',
    };
  }

  /** Write a new email from instructions (the AI composes subject and body). */
  async composeEmail({ instructions = '', recipientName = '', tone = 'professional', senderProfile = {} } = {}) {
    await ensureTrainingLoaded();
    const prompt = `
You are a senior sales engineer at ${senderProfile.company_name || 'SAPCON Instruments Pvt. Ltd.'} (Indore, India), writing on behalf of ${senderProfile.sender_name || 'the SAPCON sales team'}.
Write a ${tone || 'professional'} business email.
Recipient: ${recipientName || 'the customer'}
Instructions from the sales team: ${instructions || 'Introduce SAPCON industrial instrumentation and offer a technical consultation.'}

SAPCON website knowledge (use accurate facts; do not invent):
${getKnowledgeContext(3000) || '(not scraped yet)'}

Sales team brief & PDF training (follow the brief for style; use only facts found in the PDFs):
${getMailTrainingContext(`${instructions} ${recipientName}`, 3500) || '(none yet)'}

Rules:
- Natural, human, crisp, SIMPLE plain English with short sentences; no AI hype words ("cutting-edge", "revolutionary", "delve", "seamless synergy").
- Make this draft fresh: ${pickOpeningAngle()}
- 2-4 short paragraphs, clear next step.
- Sign off as ${senderProfile.sender_name || 'SAPCON Sales Team'}${senderProfile.sender_designation ? ', ' + senderProfile.sender_designation : ''}, SAPCON Instruments Pvt. Ltd.

Respond strictly with valid JSON:
{ "subject": "email subject", "body": "plain text email body" }
Do NOT output markdown backticks or commentary outside JSON.
`;

    const parsed = await this._generateJson(prompt, { temperature: 0.65 });
    if (parsed && parsed.subject && parsed.body) return parsed;

    const subject = `SAPCON Instruments - ${recipientName || 'Industrial instrumentation'}`;
    return {
      subject,
      body: `Dear ${recipientName || 'Sir/Madam'},

Thank you for your interest in SAPCON Instruments Pvt. Ltd. ${instructions || 'We provide industrial level, flow and speed measurement solutions backed by 40+ years of experience.'}

Could you share your process details (medium, temperature, pressure, tank dimensions) so our application team can recommend the right instrument and share a datasheet?

Best regards,
${senderProfile.sender_name || 'SAPCON Sales Team'}${senderProfile.sender_designation ? '\n' + senderProfile.sender_designation : ''}
SAPCON Instruments Pvt. Ltd.
https://www.sapconinstruments.com`,
    };
  }

  async generateReplyEmail(incomingEmail, senderProfile) {
    await ensureTrainingLoaded();
    const fromAddr = incomingEmail.from || 'Customer';
    const subject = incomingEmail.subject || 'Inquiry';
    const bodyText = incomingEmail.body || '';
    const cleanFrom = fromAddr.split('<')[0].replace(/"/g, '').trim() || 'Client';

    const prompt = `
You are an expert technical sales engineer at ${senderProfile.company_name || 'SAPCON Instruments Pvt. Ltd.'}.
A customer sent us this email:
---
From: ${fromAddr}
Subject: ${subject}
Message Body:
${bodyText.slice(0, 1800)}
---

Write a polite, professional, and consultative technical reply addressing their question, requirements, or inquiry.
Company Profile & Competencies:
- Experience: ${senderProfile.stats?.experience || '40+ years'}
- Specialized in industrial level measurement, continuous radar/capacitive transmitters, RF admittance switches, speed monitors, MPROF flow meters, Capvel-FUEL.
- Sender: ${senderProfile.sender_name || 'Sales Team'} (${senderProfile.sender_designation || 'Technical Sales'})
- Contact Phone: ${senderProfile.sender_phone || '+91-731-4855999'}
- Website: ${senderProfile.sender_website || 'sapconinstruments.com'}

SAPCON website knowledge (use accurate facts; do not invent):
${getKnowledgeContext(3000) || '(not scraped yet)'}

Sales team brief & PDF training (follow the brief for tone and style, and use PDF facts for product details; the no-signature rule below still applies):
${getMailTrainingContext(`${subject} ${bodyText.slice(0, 800)}`, 3500) || '(none yet)'}

Reply rules:
1. Greet them by name or 'Dear Customer' if name is unavailable.
2. Answer every question they asked about SAPCON directly and specifically, according to what they asked - use the website knowledge above for facts. Do not invent products, prices or certifications.
3. Do NOT repeat words or phrases - vary sentence structure and vocabulary, never say the same thing twice.
4. If they mention an application, map it to the right SAPCON product; if key process details are missing (medium, temperature, pressure, tank height, output), ask only for what is actually needed.
5. Keep the tone warm, consultative, and concise (2-3 short paragraphs) in SIMPLE plain English with short sentences. Vary the opening line - ${pickOpeningAngle()}
6. Include a clear next step (e.g., offer a technical datasheet, discovery call, or quotation).
7. Write reply_body in clean plain text with blank lines between paragraphs. Do NOT use HTML tags (no <br>, <p>, <div>, etc.) and do NOT use markdown formatting.
8. Do NOT include a sign-off or email signature (no "Best regards", sender name, phone, or website) at the end of reply_body — the user's configured signature from Settings is appended automatically.
9. Output ONLY a valid JSON object with the exact keys:
{
  "reply_subject": "Re: ${subject.replace(/^Re:\s*/i, '')}",
  "reply_body": "Clean plain text email body without HTML tags or signature",
  "summary_of_inquiry": "One sentence summary of what the customer is asking"
}
Do NOT output any markdown backticks outside the JSON.
`;

    let parsed = await this._generateJson(prompt, { temperature: 0.55 });

    if (!parsed) {
      const replySubj = `Re: ${subject.replace(/^Re:\s*/i, '')}`;
      const replyText = `Dear ${cleanFrom},

Thank you for contacting SAPCON Instruments Pvt. Ltd. We have received your inquiry regarding ${subject}.

Our application engineering team has reviewed your note. Could you kindly share further technical specifics such as medium name, operating temperature, pressure, and tank dimensions? This will allow us to recommend the most optimal instrument (e.g. Radar Level Transmitter or RF Admittance switch) and provide an accurate technical datasheet.

We look forward to assisting you.`;

      parsed = {
        reply_subject: replySubj,
        reply_body: replyText,
        summary_of_inquiry: `Inquiry regarding ${subject}`,
      };
    } else if (parsed.reply_body) {
      parsed.reply_body = htmlToEditableText(parsed.reply_body);
    }

    return parsed;
  }
}

module.exports = {
  MailAgent,
};
