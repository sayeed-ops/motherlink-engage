// ============================================================
// User-facing prompts for the "Bulk import from JSON" sections: the project
// brief (Reddit → Settings) and the knowledge sources (Reddit → Knowledge).
//
// Since 2026-12-05 these are the operator's own texts, kept WORD FOR WORD —
// do not edit the wording without the operator's say-so. The only thing the
// code does is fill the "[INSERT …]" lines it has a value for (the company
// typed on Settings; the project's saved details on Knowledge). Lines it has
// no value for stay as "[INSERT …]" for the person to fill in.
//
// The previous prompts are archived unchanged in ./import-prompts-v1.ts.
// ============================================================

import type { RedditProject } from './types';

/** The company context the sources prompt bakes in. A subset of RedditProject so
 *  callers (e.g. Engage's split Project + module config) can build it directly. */
export type SourcesPromptContext = Pick<
  RedditProject,
  | 'name'
  | 'websiteUrl'
  | 'companyDescription'
  | 'targetCustomer'
  | 'productService'
  | 'brandMentionStyle'
  | 'forbiddenPhrases'
>;

export const PROJECT_BRIEF_PROMPT = `You are helping me set up a new project in our internal Reddit Visibility tool.

## IMPORTANT — SCOPE OF THIS REQUEST

This prompt is about ONE specific company or campaign identified below. If we have discussed other businesses or projects in this conversation, IGNORE THEM completely.

## THE COMPANY

Company name or URL: [INSERT COMPANY]

Additional campaign context: [INSERT IF APPLICABLE]

Target subreddits: [INSERT IF PREDEFINED]

## WHAT THE TOOL DOES

For a given client, the tool monitors target subreddits for relevant discussions, scores each post as REPLY / MAYBE / SKIP, and generates short, knowledgeable reply drafts grounded in verified knowledge sources.

A human reviews every draft before anything is posted.

Replies should contribute meaningfully to existing conversations through informed opinions, observations, comparisons, arguments, constructive disagreements and factual explanations.

The objective is conversational participation, not customer support or conventional marketing copy.

## WHAT I NEED FROM YOU

A single JSON object representing the project setup for the company or campaign above.

## OUTPUT FORMAT

Return exactly one fenced JSON block. No prose or commentary.

## SCHEMA

\`\`\`json
{
  "name": "",
  "websiteUrl": "",
  "companyDescription": "",
  "targetCustomer": "",
  "productService": "",
  "targetSubreddits": [],
  "keywords": [],
  "brandMentionStyle": "",
  "forbiddenPhrases": []
}
\`\`\`

## RESEARCH PROCESS

Before generating the project:

1. Understand the company's products, services, educational resources, audience, competitors and market positioning.
2. Identify the problems, interests, preferences, activities and debates associated with its industry.
3. Identify recurring conversations in which the company has genuine subject-matter knowledge to contribute.
4. Determine whether the project is evergreen, product-specific, event-driven or campaign-specific.
5. Research relevant communities and the vocabulary people actually use when discussing these subjects.

Do not assume that every relevant conversation must involve purchase intent.

## CONTENT SCOPE

Represent the company across the following dimensions where applicable:

- Products and services
- Individual product features
- Competitors and alternatives
- Customer problems and frustrations
- Educational topics and resources
- Audience interests and activities
- Industry debates and misconceptions
- Adjacent products and experiences
- Relevant events, trends and seasonal developments

Adjust the weighting according to the campaign objective rather than applying a fixed commercial-to-educational ratio.

For event-driven campaigns, prioritise the event, associated entities, relevant discussions and time-sensitive context.

## FIELD REQUIREMENTS

**name**

Brand or campaign name as the audience knows it.

**websiteUrl**

Full official website URL with HTTPS.

**companyDescription**

2–4 sentences describing the company, its offerings, relevant subject-matter expertise and the project's discussion scope.

Explain what conversations the project is intended to contribute to, not just what the company sells.

**targetCustomer**

Describe the specific audiences, situations, interests, problems and discussion behaviours relevant to the project.

Include people participating in relevant conversations, not only people actively looking to purchase something.

**productService**

One sentence describing the company's relevant products, services and educational value.

**targetSubreddits**

Select 5–10 verified, existing subreddits without the r/ prefix.

Include a suitable mixture of:

- Core product or industry communities
- Specialist subject-matter communities
- Communities discussing related problems
- Relevant audience and interest communities
- Event-specific communities where applicable

Prioritise topical relevance and genuine discussion activity rather than subreddit size alone.

Check whether the intended participation is permitted by community rules.

If the user provides a specific subreddit list, use only those subreddits.

**keywords**

Generate 8–14 searchable seed phrases based on actual discussion vocabulary.

Cover relevant combinations of:

- Product and feature discussions
- Competitor comparisons
- Recurring problems and frustrations
- Personal preferences and experiences
- Common disagreements and debates
- Educational topics
- Relevant entities, events and developments

Keywords should identify existing conversations rather than merely describe the company's offerings.

Avoid overly broad category words and unnecessarily long search phrases.

For event-driven campaigns, include alternative spellings, abbreviations, entity names and event-specific terminology.

Distinguish verified discussion vocabulary from proposed seed keywords.

**brandMentionStyle**

Define both conversational behaviour and appropriate brand participation.

The reply generator should:

- Lead with the user's problem, opinion or discussion topic.
- Take a clear, reasoned position when appropriate.
- Contribute an overlooked detail, comparison, observation or constructive counterargument.
- Match the energy and formality of the conversation.
- Prefer concise responses of approximately 15–50 words.
- Avoid unnecessary summaries, formal introductions and customer-service language.
- Mention the brand only when genuinely relevant and permitted.
- Clearly disclose commercial affiliations when relevant.
- Never fabricate personal experiences, testimonials or independent identities.
- Never push, never spam.

Ordinary topical discussions should remain non-promotional when a commercial reference would not add genuine value.

**forbiddenPhrases**

Provide 4–8 phrases that the generator must avoid.

Include misleading claims, promotional clichés, fabricated experience statements, competitor attacks and unnecessarily robotic language.

## QUALITY BAR

- Research and verify factual company information.
- Do not invent subreddits, product features, resources or customer experiences.
- Do not confuse topical relevance with commercial intent.
- Do not force brand mentions into unrelated conversations.
- Avoid marketing language.
- Respect community rules, disclosure requirements and applicable restrictions.
- Generate directly unless essential campaign information is missing.`;

export const KNOWLEDGE_SOURCES_PROMPT = `You are helping me set up knowledge sources for a project in our internal Reddit Visibility tool.

## IMPORTANT — SCOPE OF THIS REQUEST

This prompt is about ONE specific company or campaign identified below. If we have discussed other businesses or projects in this conversation, IGNORE THEM completely.

## THE COMPANY

Company name: [INSERT]

Website: [INSERT]

Description: [INSERT]

Target customer: [INSERT]

Product / service: [INSERT]

Brand mention style: [INSERT]

Forbidden phrases: [INSERT]

Additional campaign context: [INSERT IF APPLICABLE]

## CONTEXT

Knowledge sources are 4–8 short, factual references that ground the tool's Reddit reply drafts in verified information.

The tool uses these knowledge sources to participate in existing conversations through:

- Informed opinions
- Observations
- Arguments
- Comparisons
- Constructive disagreements
- Alternative interpretations
- Factual explanations

Knowledge sources should provide enough subject-matter depth to support multiple reasonable perspectives rather than merely answering customer questions.

The objective is knowledgeable, conversational participation, not customer support or conventional marketing copy.

## WHAT I NEED FROM YOU

A JSON array of knowledge source objects for the company or campaign above.

## OUTPUT FORMAT

Return exactly one fenced JSON block containing an array. No prose or commentary.

## SCHEMA

\`\`\`json
[
  {
    "type": "url",
    "title": "",
    "url": "",
    "summary": "",
    "keyPoints": [],
    "answerAngles": [],
    "relatedProblems": []
  }
]
\`\`\`

## CONVERSATION-ORIENTED RESEARCH

Before selecting knowledge sources, identify the recurring conversations, arguments, disagreements, interests and misconceptions associated with the project's subject.

Research relevant community discussions alongside authoritative factual sources.

For each potential knowledge source, consider:

- What interesting opinions could this knowledge support?
- What common assumptions could it challenge?
- What comparisons could it enable?
- What overlooked details could it introduce?
- What recurring conversations could benefit from it?
- Can it support different reasonable perspectives?
- Does it provide specific details rather than generic information?

Prioritise sources that enable multiple substantive contributions instead of sources that only answer a narrow factual question.

## COVERAGE

Aim for 4–8 high-quality knowledge sources selected according to the project's objectives and recurring discussion topics.

Distribute knowledge across the following categories:

### 1. Factual knowledge

Verified statistics, historical information, technical details, product functionality, current developments and relevant events.

### 2. Analytical knowledge

Detailed analysis, comparisons, competing interpretations, industry perspectives, strengths, weaknesses and factors influencing outcomes.

### 3. Community intelligence

Recurring debates, popular opinions, disagreements, misconceptions, frustrations and interests identified through genuine community research.

Distinguish community opinions from established facts.

### 4. Brand knowledge

Relevant products, services, educational resources, official announcements, documented limitations and verified promotional conditions.

Sources may include:

- Company-owned educational resources
- Official product documentation
- Authoritative third-party publications
- Industry research and reports
- Official organisations
- Technical analysis
- Historical records
- Relevant community discussions
- Official campaign documents

Do not restrict sources to company-owned websites.

Prioritise their usefulness to the conversation rather than their association with the brand.

Adjust the source distribution according to the project type.

For event-driven campaigns, prioritise current event information, historical context, relevant entities, analytical perspectives and official campaign conditions.

For evergreen campaigns, prioritise recurring problems, product knowledge, comparisons, industry debates and educational resources.

## FIELD REQUIREMENTS

**type**

Use "url" for a verified web page.

Use "pasted_text" for supplied documents, internal campaign references or explicitly labelled research syntheses that do not have a single source URL.

**title**

A short, descriptive title that identifies the source's subject and knowledge value.

Prefer descriptive titles such as:

- Historical Performance and Tactical Lessons
- Product Limitations and Trade-offs
- Competitor Comparison and User Preferences
- Common Misconceptions and Technical Context

**url**

The full, verified source URL.

Use null for pasted_text sources.

Never invent a URL or assume a page exists.

**summary**

2–3 factual sentences explaining what the source establishes and why it is relevant to existing discussions.

Include contextual details, limitations or competing perspectives where supported.

Distinguish historical information from current conditions.

**keyPoints**

3–5 specific, verifiable factual claims supported by the source.

Prefer facts with enough substance to support an interesting observation, comparison or argument.

Include relevant specifics such as:

- Historical outcomes
- Product capabilities and limitations
- Meaningful statistics
- Technical differences
- Relevant examples
- Factors influencing outcomes
- Documented trade-offs

Avoid vague statements, promotional claims and unsupported conclusions.

Separate facts from interpretation.

**answerAngles**

3–5 specific conversational angles that can be developed from the source.

These should include, where appropriate:

- Debatable interpretations
- Overlooked details
- Comparisons and trade-offs
- Counterarguments
- Common misconceptions
- Alternative perspectives
- Reasoned predictions where appropriate
- Constructive criticism

Frame angles as meaningful positions or questions to discuss rather than generic subjects to explain.

Examples:

Weak: "Explaining product features"

Stronger: "Whether the additional features justify the higher price"

Weak: "Historical match context"

Stronger: "Why previous results may be misleading when predicting the next match"

Weak: "Competitor comparison"

Stronger: "Situations where the cheaper competitor may actually be the better fit"

Each angle should enable substantive conversational participation without forcing a predetermined conclusion.

**relatedProblems**

3–5 realistic examples of discussion triggers.

Include a mixture of:

- Questions
- Opinions
- Complaints
- Controversial statements
- Assumptions
- Comparisons
- Personal preferences
- Recurring disagreements

Do not restrict these to customer pain points or purchase intent.

Use natural language resembling how people discuss the topic on Reddit.

Examples:

- Everyone seems to be overlooking this feature.
- I don't understand why people pay extra for this.
- That previous result doesn't tell us much.
- People are giving this company too much credit.
- The cheaper alternative works perfectly fine for me.

Treat generated examples as hypothetical discussion triggers, not verified Reddit quotations.

## KNOWLEDGE QUALITY

The resulting knowledge must support short, confident and conversational contributions.

Confidence should come from specific subject-matter knowledge and sound reasoning, not exaggerated certainty.

Do not:

- Invent statistics, URLs, product features or quotations.
- Present speculation as established fact.
- Fabricate personal experiences or testimonials.
- Treat community opinions as verified facts.
- Disguise commercial affiliation.
- Force brand references into ordinary discussions.
- Use stale information as though it is current.
- Include sources merely because they mention the brand.

Verify every source before including it.

For time-sensitive information, identify the relevant date and indicate when information requires rechecking.

All sources and answer angles must respect the project's brand mention style, community rules and applicable restrictions.

Generate directly unless essential information is missing.`;

/** Replace one whole "<label>[INSERT…]" line, only when there is a value. */
function fill(text: string, line: string, value: string): string {
  const v = value.trim();
  if (!v) return text;
  const at = text.indexOf(line);
  if (at < 0) return text;
  const prefix = line.slice(0, line.indexOf('['));
  return text.slice(0, at) + prefix + v + text.slice(at + line.length);
}

export function buildProjectImportPrompt(companyIdentifier: string): string {
  return fill(PROJECT_BRIEF_PROMPT, 'Company name or URL: [INSERT COMPANY]', companyIdentifier);
}

export function buildSourcesImportPrompt(project: SourcesPromptContext): string {
  let text = KNOWLEDGE_SOURCES_PROMPT;
  text = fill(text, 'Company name: [INSERT]', project.name ?? '');
  text = fill(text, 'Website: [INSERT]', project.websiteUrl ?? '');
  text = fill(text, 'Description: [INSERT]', project.companyDescription ?? '');
  text = fill(text, 'Target customer: [INSERT]', project.targetCustomer ?? '');
  text = fill(text, 'Product / service: [INSERT]', project.productService ?? '');
  text = fill(text, 'Brand mention style: [INSERT]', project.brandMentionStyle ?? '');
  text = fill(text, 'Forbidden phrases: [INSERT]', (project.forbiddenPhrases ?? []).join(', '));
  return text;
}
