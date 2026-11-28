// The owner's site rules for one bot: the sites its web reads and its browser may open. A site on its never list is
// refused; with an only list, so is every site not on it. A site covers its subdomains ("example.com" is also
// "mail.example.com"). Checked before anything else about an address, whether or not outside text came in.
import type { SiteRules } from "@knightcode/bots-protocol";

/** Whether `host` is `site` or one of its subdomains. */
const within = (host: string, site: string) => host === site || host.endsWith(`.${site}`);

/** What the bot is told when its rules refuse `url`; undefined when they let it open. */
export function siteRuleRefusal(url: string, rules: SiteRules | undefined): string | undefined {
	if (!rules || (!rules.only && !rules.never?.length)) return undefined;
	let host: string;
	try {
		host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
	} catch {
		return undefined;
	}
	const tail =
		"Tell the owner which site you need and why, or find what you need on a site the rules allow; do not try another way to reach it.";
	if (rules.never?.some((site) => within(host, site)))
		return `${host} is on the sites the owner never lets you open. ${tail}`;
	if (rules.only && !rules.only.some((site) => within(host, site)))
		return rules.only.length
			? `The owner lets you open only ${rules.only.join(", ")}; ${host} is not one of them. ${tail}`
			: `The owner does not let you open any site. ${tail}`;
	return undefined;
}
