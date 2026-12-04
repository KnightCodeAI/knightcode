// Where the account is signed in: each device with when it was last used, a sign-out for each one but this, and one
// for every other device at once. This device signs out with Sign out above.
import type { SignedInDevice } from "@knightcode/bots-protocol";
import { Laptop, LogOut, Monitor, Smartphone } from "../icons/index.ts";
import { formatAge, formatDay } from "../chat/layout.ts";
import { Button } from "../primitives/Button.tsx";
import { useToast } from "../primitives/Toast.tsx";
import { useResource, useStore } from "../state/store.ts";
import { SettingsCard, SettingsRow, SettingsSection } from "./parts.tsx";

/** The "Where you're signed in" section. */
export function SignedInDevices() {
	const store = useStore();
	const toast = useToast();
	const { data } = useResource("devices", (api) => api.listDevices({}));
	const devices = data?.devices ?? [];
	const others = devices.filter((device) => !device.current);
	if (devices.length === 0) return null;
	const signOut = (id: string, name: string) =>
		void store.api
			.signOutDevice({ id })
			.then(() => toast({ text: `Signed out ${name}`, tone: "success" }))
			.catch(() => toast({ text: `${name} could not be signed out`, detail: "Try again.", tone: "error" }))
			.finally(() => store.reload("devices"));
	const signOutOthers = () =>
		void store.api
			.signOutOtherDevices({})
			.then(({ signedOut }) =>
				toast({ text: `Signed out ${signedOut} ${signedOut === 1 ? "device" : "devices"}`, tone: "success" }),
			)
			.catch(() => toast({ text: "The other devices could not be signed out", detail: "Try again.", tone: "error" }))
			.finally(() => store.reload("devices"));
	return (
		<SettingsSection title="Where you're signed in">
			<SettingsCard>
				{devices.map((device) => (
					<SettingsRow
						key={device.id}
						title={
							<span className="kb-set-inline">
								<DeviceIcon name={device.name} /> {device.name}
							</span>
						}
						hint={deviceHint(device)}
						control={
							device.current ? undefined : (
								<button
									type="button"
									className="kb-hover-actions__button"
									aria-label={`Sign out ${device.name}`}
									title="Sign out"
									onClick={() => signOut(device.id, device.name)}
								>
									<LogOut size={14} />
								</button>
							)
						}
					/>
				))}
				{others.length > 0 && (
					<SettingsRow
						title="Other devices"
						hint="Ends every sign-in but this one. Those devices need to sign in again."
						control={
							<Button variant="subtle" size="sm" onClick={signOutOthers}>
								Sign out everywhere else
							</Button>
						}
					/>
				)}
			</SettingsCard>
		</SettingsSection>
	);
}

/** "This device · signed in 28 Nov", or "Last used 3h ago · signed in 28 Nov". */
export function deviceHint(device: SignedInDevice, now = Date.now()): string {
	const signedIn = `signed in ${formatDay(device.signedInAt)}`;
	if (device.current) return `This device · ${signedIn}`;
	const age = formatAge(device.lastSeenAt, now);
	return `Last used ${age === "now" ? "just now" : `${age} ago`} · ${signedIn}`;
}

/** A phone, the desktop app, or a computer's browser. */
function DeviceIcon({ name }: { name: string }) {
	if (/iOS|Android/.test(name)) return <Smartphone size={14} />;
	if (name.startsWith("Desktop app")) return <Monitor size={14} />;
	return <Laptop size={14} />;
}
