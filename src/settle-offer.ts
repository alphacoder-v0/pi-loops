import type { StepRefusal } from "./ask.ts";
import type { SayOutcome } from "./answers.ts";
import { settleNoLine, settleQuestion, settleYesLine, SETTLE_YES, SETTLE_NO, yesTerminalLine } from "./inbox-card.ts";
import type { InboxEntry as Finding } from "./inbox.ts";
import { redact } from "./redact.ts";
import { type AnswerContext, type Proposal, type ProposalStores, askProposal, proposalLabel } from "./watch-plan.ts";

export type Offer = { kind: "question"; finding: Finding } | { kind: "proposal"; proposal: Proposal };

export interface SettleState {
	sessionId: string | undefined;
	held: boolean;
	idle: boolean;
	queued: number;
	mode: string;
	hasUI: boolean;
}

export interface SettleInput extends SettleState {
	findings: readonly Finding[];
	proposals: readonly Proposal[];
	offered: ReadonlySet<string>;
}

export function settleReady(state: SettleState): boolean {
	return state.sessionId !== undefined && state.held && state.idle && state.queued === 0 && state.mode !== "rpc" && state.hasUI;
}

const offerId = (offer: Offer): string => (offer.kind === "question" ? offer.finding.id : offer.proposal.kind === "schedule" ? offer.proposal.job.id : offer.proposal.rule.id);
const proposedAt = (p: Proposal): string => (p.kind === "schedule" ? p.job.proposed?.at : p.rule.proposed?.at) ?? "";
const proposedIn = (p: Proposal): string | undefined => (p.kind === "schedule" ? p.job.proposed?.session : p.rule.proposed?.session);
const byTime = <T>(at: (x: T) => string) => (a: T, b: T) => Date.parse(at(a)) - Date.parse(at(b));

export function settleOffers(input: SettleInput): Offer[] {
	if (!settleReady(input)) return [];
	const here = input.sessionId;
	const questions = input.findings
		.filter((f) => f.status === "new" && f.ask !== undefined && f.ask.lane === here && !input.offered.has(f.id))
		.sort(byTime((f) => f.created_at))
		.map((finding): Offer => ({ kind: "question", finding }));
	const proposals = input.proposals
		.filter((p) => proposedIn(p) === here && !input.offered.has(offerId({ kind: "proposal", proposal: p })))
		.sort(byTime(proposedAt))
		.map((proposal): Offer => ({ kind: "proposal", proposal }));
	return [...questions, ...proposals];
}

export interface OfferDeps {
	select(title: string, options: string[]): Promise<string | undefined>;
	say(id: string, word: "yes" | "no"): Promise<SayOutcome>;
	proposals: { stores: ProposalStores; ctx: AnswerContext & { pollSecs: number; home?: string } };
	loopName(jobId: string): string | undefined;
	refused(id: string, refusal: StepRefusal): string;
	stillOk(): boolean;
	offered: Set<string>;
	print(line: string): void;
}

export type OfferResult =
	| { kind: "question"; id: string; said: SayOutcome["said"] | "esc" }
	| { kind: "proposal"; id: string; outcome: "set" | "cancelled" | "already" | "still" };

function staysProposed(p: Proposal): string {
	const label = redact(proposalLabel(p));
	return `the watch stays proposed: ${p.kind === "schedule" ? "/cron enable" : "/triggers enable"} ${label} asks again`;
}

async function offerQuestion(finding: Finding & { ask: NonNullable<Finding["ask"]> }, deps: OfferDeps): Promise<OfferResult> {
	const { title, options } = settleQuestion(finding, deps.loopName);
	const answer = await deps.select(title, options);
	if (answer !== SETTLE_YES && answer !== SETTLE_NO) return { kind: "question", id: finding.id, said: "esc" };
	const said = await deps.say(finding.id, answer === SETTLE_YES ? "yes" : "no");
	const lane = finding.ask.lane;
	if (said.said === "nothing") deps.print(deps.refused(finding.id, said.refusal));
	else if (said.said === "Y1") deps.print(settleYesLine(finding, lane, deps.loopName));
	else if (said.said === "N1") deps.print(settleNoLine(finding, lane, deps.loopName));
	else if (said.said === "Y2") deps.print(yesTerminalLine(said, "", true));
	return { kind: "question", id: finding.id, said: said.said };
}

async function offerProposal(p: Proposal, deps: OfferDeps): Promise<OfferResult> {
	const answered = await askProposal(p, deps.select, deps.proposals.stores, deps.proposals.ctx);
	deps.print(answered.outcome === "still" ? staysProposed(p) : answered.line);
	return { kind: "proposal", id: offerId({ kind: "proposal", proposal: p }), outcome: answered.outcome };
}

export async function offerAtSettle(offers: readonly Offer[], deps: OfferDeps): Promise<OfferResult[]> {
	const results: OfferResult[] = [];
	for (const offer of offers) {
		if (!deps.stillOk()) break;
		deps.offered.add(offerId(offer));
		if (offer.kind === "question" && offer.finding.ask) results.push(await offerQuestion({ ...offer.finding, ask: offer.finding.ask }, deps));
		else if (offer.kind === "proposal") results.push(await offerProposal(offer.proposal, deps));
	}
	return results;
}

export function oneRunAtATime<A, T>(run: (arg: A) => Promise<T>): (arg: A) => Promise<T> | undefined {
	let open = false;
	return (arg) => {
		if (open) return undefined;
		open = true;
		return run(arg).finally(() => {
			open = false;
		});
	};
}
