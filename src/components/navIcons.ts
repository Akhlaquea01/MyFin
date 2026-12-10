import {
	ArrowLeftRight,
	BarChart3,
	Database,
	Inbox,
	PiggyBank,
	Settings,
	Tags,
	TrendingUp,
	Wallet,
	type LucideIcon
} from 'lucide-react';

/** Sidebar icon per screen of an unfolded hub; the hubs test fails if one is missing. */
export const SCREEN_ICONS: Record<string, LucideIcon> = {
	'/transactions': ArrowLeftRight,
	'/review': Inbox,
	'/accounts': Wallet
};

/** Sidebar icon per folded hub. */
export const HUB_ICONS: Record<string, LucideIcon> = {
	categories: Tags,
	plan: PiggyBank,
	wealth: TrendingUp,
	insights: BarChart3,
	data: Database,
	settings: Settings
};
