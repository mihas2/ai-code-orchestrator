import React from "react"

import { Package } from "@aico/package"
import { render, screen } from "@/utils/test-utils"
import i18next, { loadTranslations } from "@/i18n/setup"
import en from "@/i18n/locales/en/chat.json"

import Announcement from "../Announcement"

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: i18next.t }),
}))

describe("Announcement", () => {
	beforeAll(() => {
		loadTranslations()
	})

	it("renders the current version and the localized release notes", () => {
		render(<Announcement hideAnnouncement={vi.fn()} />)

		const release = en.announcement.finalRelease
		expect(screen.getByRole("heading", { name: `AI Code Orchestrator ${Package.version}` })).toBeInTheDocument()
		expect(screen.getByText(release.intro.replace("{{version}}", Package.version))).toBeInTheDocument()
		expect(screen.getByText(release.continuity)).toBeInTheDocument()
		expect(screen.getByText(release.alternatives)).toBeInTheDocument()
		expect(screen.getByText(release.signoff)).toBeInTheDocument()
	})

	it("does not render legacy release links", () => {
		render(<Announcement hideAnnouncement={vi.fn()} />)

		expect(screen.queryByRole("link")).not.toBeInTheDocument()
	})

	it("does not render corporate handoff links", () => {
		render(<Announcement hideAnnouncement={vi.fn()} />)

		expect(screen.queryByRole("listitem")).not.toBeInTheDocument()
		expect(screen.queryByText("chat:announcement.handoff.description")).not.toBeInTheDocument()
		expect(screen.queryByRole("link", { name: "X" })).not.toBeInTheDocument()
	})
})
