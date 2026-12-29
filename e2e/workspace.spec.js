const { test, expect } = require("@playwright/test");

async function login(page, email = "admin@example.test", target = "/leads") {
  await page.goto(target);
  await page.getByLabel("Work email", { exact: true }).fill(email);
  await page
    .getByLabel("Password", { exact: true })
    .fill("browser-test-password");
  await page.getByRole("button", { name: "Sign in to workspace" }).click();
  await expect(page.locator(".layout")).toBeVisible();
}

test("lead creation, pipeline, follow-up, archive, CSV and logout work together", async ({
  page,
}) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page);
  await expect(page).toHaveURL(/\/leads$/);
  await page.getByRole("button", { name: "New lead" }).click();
  await page.getByLabel("Contact person").fill("Browser Flow Lead");
  await page.getByLabel("Company", { exact: true }).fill("Example Co");
  await page.getByRole("dialog").getByLabel("Service").selectOption("Recruitment");
  await page.getByLabel("Deal value").fill("125000");
  await page.getByLabel("Next follow-up").fill("2030-12-10T10:30");
  await page.getByRole("button", { name: "Create lead" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expect(page.locator("#lead-table")).toContainText("Browser Flow Lead");
  await expect(page.locator("#lead-table")).toContainText("Recruitment");
  await page.reload();
  await expect(page.locator("#lead-table")).toContainText("Browser Flow Lead");
  await page.locator('nav [data-page="Pipeline"]').click();
  await page
    .getByLabel("Stage for Browser Flow Lead")
    .selectOption("Hold");
  await expect(
    page
      .locator(".column")
      .filter({ has: page.locator(".columnhead", { hasText: "Hold" }) }),
  ).toContainText("Browser Flow Lead");
  await page.locator('nav [data-page="Follow-ups"]').click();
  await page
    .getByRole("button", { name: "Browser Flow Lead", exact: true })
    .click();
  await expect(page.locator(".lead-meta")).toContainText("Created:");
  await expect(page.getByLabel("Next action")).toHaveCount(0);
  await page.getByLabel("Activity type").selectOption("call");
  await page
    .getByLabel("Activity details")
    .fill("Proposal reviewed with client");
  await page.getByLabel("Mark current follow-up complete").check();
  await page.getByRole("button", { name: "Log activity" }).click();
  await expect(page.getByRole("dialog")).toContainText(
    "Proposal reviewed with client",
  );
  await expect(page.getByLabel("Next follow-up")).toHaveValue("");
  await page.getByRole("button", { name: "Archive lead", exact: true }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await page.locator('nav [data-page="Leads"]').click();
  await page.getByLabel("Show active or archived").selectOption("true");
  await page
    .getByRole("button", { name: "Browser Flow Lead", exact: true })
    .click();
  await page.getByRole("button", { name: "Restore lead" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await page.getByLabel("Show active or archived").selectOption("false");
  await expect(page.locator("#lead-table")).toContainText("Browser Flow Lead");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV" }).click();
  expect((await download).suggestedFilename()).toBe("orbit-leads.csv");
  await page
    .getByRole("button", { name: "Sign out", exact: true })
    .first()
    .click();
  await expect(
    page.getByRole("button", { name: "Sign in to workspace" }),
  ).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Work email")).toBeVisible();
  expect(errors).toEqual([]);
});

test("all named pages survive reload and browser navigation", async ({
  page,
}) => {
  await login(page, "admin@example.test", "/team/");
  await expect(page).toHaveURL(/\/team$/);
  const pages = {
    Overview: "/",
    Leads: "/leads",
    Recruitment: "/recruitment",
    BGV: "/bgv",
    Pipeline: "/pipeline",
    "Follow-ups": "/follow-ups",
    Team: "/team",
    Activity: "/activity",
  };
  for (const [name, pathname] of Object.entries(pages)) {
    await page.locator(`nav [data-page="${name}"]`).click();
    await expect(page).toHaveURL(
      new RegExp(pathname === "/" ? "/$" : pathname + "$"),
    );
    await page.reload();
    await expect(page.locator("nav .active")).toContainText(name);
    await expect(page.locator("#view")).not.toBeEmpty();
  }
  await page.locator('nav [data-page="Leads"]').click();
  await page.locator('nav [data-page="Pipeline"]').click();
  await page.goBack();
  await expect(page.locator("nav .active")).toContainText("Leads");
  await page.goForward();
  await expect(page.locator("nav .active")).toContainText("Pipeline");
});

test("team account creation, password reset and sales permissions", async ({
  page,
  browser,
}) => {
  await login(page, "admin@example.test", "/team");
  await page.getByRole("button", { name: "Add teammate" }).click();
  await page.getByLabel("Full name").fill("Browser Teammate");
  await page
    .getByLabel("Work email", { exact: true })
    .fill("teammate@example.test");
  await page
    .getByLabel("New password", { exact: true })
    .fill("teammate-password-123");
  await page.getByLabel("Confirm password").fill("teammate-password-123");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  const card = page
    .locator(".teamcard")
    .filter({ hasText: "teammate@example.test" });
  await card.getByRole("button", { name: "Edit account & access" }).click();
  const savedPw = page.getByLabel("Current password");
  await expect(savedPw).toHaveValue("teammate-password-123");
  await expect(savedPw).toHaveAttribute("type", "text");
  await page
    .getByLabel("New password", { exact: true })
    .fill("replacement-password-123");
  await page.getByLabel("Confirm password").fill("replacement-password-123");
  await page.getByLabel("Create leads", { exact: true }).uncheck();
  await page.getByRole("button", { name: "Save account changes" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  const context = await browser.newContext();
  const sales = await context.newPage();
  await sales.goto(page.url());
  await sales.getByLabel("Work email").fill("teammate@example.test");
  await sales
    .getByLabel("Password", { exact: true })
    .fill("replacement-password-123");
  await sales.getByRole("button", { name: "Sign in to workspace" }).click();
  await expect(sales.locator(".layout")).toBeVisible();
  await expect(sales.locator('nav [data-page="Team"]')).toHaveCount(0);
  await expect(sales.locator("#view")).not.toContainText("Open pipeline");
  await expect(sales.locator("#view")).not.toContainText("Won revenue");
  await sales.locator('nav [data-page="Leads"]').click();
  await expect(sales.locator("th", { hasText: "Value" })).toHaveCount(0);
  await expect(sales.getByRole("button", { name: "New lead" })).toBeDisabled();
  await sales.locator('nav [data-page="Overview"]').click();
  await expect(sales).toHaveURL(/\/$/);
  await card.getByRole("button", { name: "Deactivate access" }).click();
  await sales.getByRole("button", { name: "Refresh workspace" }).click();
  await expect(sales.getByLabel("Work email")).toBeVisible();
  await context.close();
});

test("expired session closes sensitive dialogs and clears account filters", async ({
  page,
  context,
}) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page);
  await page.getByLabel("Search leads").fill("Private search");
  await page.getByRole("button", { name: "New lead" }).click();
  await page.getByLabel("Contact person").fill("Unsaved sensitive lead");
  await context.clearCookies();
  await page.getByRole("button", { name: "Create lead" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expect(page.getByLabel("Work email")).toBeVisible();
  await page.getByLabel("Work email").fill("sales@example.test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("browser-test-password");
  await page.getByRole("button", { name: "Sign in to workspace" }).click();
  await expect(page.getByLabel("Search leads")).toHaveValue("");
  await expect(page.getByRole("button", { name: "New lead" })).toBeDisabled();
  expect(errors).toEqual([]);
});

test("invalid successful responses are visible and history tab is removed", async ({
  page,
}) => {
  await login(page);
  await expect(page.locator('nav [data-page="History"]')).toHaveCount(0);
  await page.getByRole("button", { name: "New lead" }).click();
  await page.getByLabel("Contact person").fill("Must not appear saved");
  await page.route("**/api/leads", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<html>Proxy error</html>",
    }),
  );
  await page.getByRole("button", { name: "Create lead" }).click();
  await expect(page.locator("#form-error")).toContainText(
    "Invalid server response",
  );
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("mobile workspace and dialog remain usable", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, "admin@example.test", "/");
  await page.getByRole("button", { name: "New lead" }).click();
  await expect(page.getByLabel("Contact person")).toBeVisible();
  await expect(page.getByRole("dialog").getByLabel("Service")).toBeVisible();
  await page.getByRole("button", { name: "Close dialog" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expect(
    page.getByRole("button", { name: "Refresh workspace" }),
  ).toBeVisible();
  await page.screenshot({
    path: "test-results/mobile-workspace.png",
    fullPage: true,
  });
});

test("CSV bulk import, quick follow-up actions, pipeline filter and own password change work", async ({
  page,
}) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page, "admin@example.test", "/leads");
  await page.getByRole("button", { name: "Import CSV" }).click();
  await page
    .locator("#csv-text")
    .fill(
      "Name,Company,Phone,Email,Value,Source\nCSV Lead One,Orbit Tech,9876500001,csv1@example.test,75000,Website",
    );
  await expect(page.locator("#csv-preview")).toContainText("Ready to import 1 lead");
  await page.getByRole("button", { name: "Import leads" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expect(page.locator("#lead-table")).toContainText("CSV Lead One");

  await page.getByRole("button", { name: "CSV Lead One", exact: true }).click();
  await page.getByLabel("Next follow-up").fill("2025-01-10T10:00");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();

  await page.locator('nav [data-page="Follow-ups"]').click();
  await expect(page.locator("#view")).toContainText("CSV Lead One");
  await page.locator('[data-quick-done]').first().click();
  await expect(page.locator("#view")).not.toContainText("CSV Lead One");

  await page.locator('nav [data-page="Pipeline"]').click();
  await page.getByLabel("Filter pipeline", { exact: true }).fill("CSV Lead");
  await expect(page.locator("#pipeline-board")).toContainText("CSV Lead One");

  await page.getByRole("button", { name: "Change password" }).first().click();
  await page.getByLabel("Current password").fill("browser-test-password");
  await page.getByLabel("New password (12–200 chars)").fill("updated-browser-pass-123");
  await page.getByLabel("Confirm new password").fill("updated-browser-pass-123");
  await page.getByRole("button", { name: "Update password" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await page.getByRole("button", { name: "Refresh workspace" }).click();
  await expect(page.locator(".layout")).toBeVisible();
  await page.getByRole("button", { name: "Change password" }).first().click();
  await page.getByLabel("Current password").fill("updated-browser-pass-123");
  await page.getByLabel("New password (12–200 chars)").fill("browser-test-password");
  await page.getByLabel("Confirm new password").fill("browser-test-password");
  await page.getByRole("button", { name: "Update password" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  expect(errors).toEqual([]);
});

test("sidebar Recruitment and BGV buttons isolate leads by selected service", async ({
  page,
}) => {
  await login(page, "admin@example.test", "/leads");
  await page.locator('nav [data-page="BGV"]').click();
  await expect(page).toHaveURL(/\/bgv$/);
  await page.getByRole("button", { name: "New lead" }).click();
  await expect(page.getByRole("dialog").getByLabel("Service")).toHaveValue("BGV");
  await page.getByLabel("Contact person").fill("BGV Only Lead");
  await page.getByRole("button", { name: "Create lead" }).click();
  await expect(page.locator("#lead-table")).toContainText("BGV Only Lead");

  await page.locator('nav [data-page="Recruitment"]').click();
  await expect(page).toHaveURL(/\/recruitment$/);
  await expect(page.locator("#lead-table")).not.toContainText("BGV Only Lead");
  await page.getByRole("button", { name: "New lead" }).click();
  await expect(page.getByRole("dialog").getByLabel("Service")).toHaveValue(
    "Recruitment",
  );
  await page.getByLabel("Contact person").fill("Recruitment Only Lead");
  await page.getByRole("button", { name: "Create lead" }).click();
  await expect(page.locator("#lead-table")).toContainText("Recruitment Only Lead");

  await page.locator('nav [data-page="BGV"]').click();
  await expect(page.locator("#lead-table")).toContainText("BGV Only Lead");
  await expect(page.locator("#lead-table")).not.toContainText(
    "Recruitment Only Lead",
  );
});

test("editable lead created date and persistent custom fields across all leads", async ({
  page,
}) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page, "admin@example.test", "/leads");
  await page.getByRole("button", { name: "New lead" }).click();
  await page.getByRole("button", { name: "Add your own field" }).click();
  await page.getByLabel("New field name").fill("City");
  await page.getByRole("button", { name: "Add field", exact: true }).click();
  await expect(page.getByRole("dialog").getByLabel("City", { exact: true })).toBeVisible();

  await page.getByLabel("Contact person").fill("Custom Date & Field Lead");
  await page.getByLabel("Lead created").fill("2025-05-10T09:15");
  await page.getByRole("dialog").getByLabel("City", { exact: true }).fill("Mumbai");
  await page.getByRole("button", { name: "Create lead" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();

  await expect(page.locator("#lead-table")).toContainText("City");
  await expect(page.locator("#lead-table")).toContainText("Mumbai");
  await expect(page.locator("#lead-table")).toContainText("10 May");

  await page.reload();
  await page.getByRole("button", { name: "New lead" }).click();
  await expect(page.getByRole("dialog").getByLabel("City", { exact: true })).toBeVisible();
  await page.getByLabel("Contact person").fill("Second Lead Auto Date");
  await page.getByRole("dialog").getByLabel("City", { exact: true }).fill("Delhi");
  await page.getByRole("button", { name: "Create lead" }).click();
  await expect(page.locator("#lead-table")).toContainText("Delhi");
  expect(errors).toEqual([]);
});

test("phone 2FA enrollment + login challenge and admin account deletion", async ({
  page,
}) => {
  const { totpAtStep } = require("../lib/totp");
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  // Admin creates a dedicated user for 2FA + deletion E2E
  await login(page, "admin@example.test", "/team");
  await page.getByRole("button", { name: "Add teammate" }).click();
  await page.getByLabel("Full name").fill("Recruiter Two");
  await page.getByLabel("Work email").fill("recruiter2@example.test");
  await page.getByLabel("New password").fill("recruiter-pass-123");
  await page.getByLabel("Confirm password").fill("recruiter-pass-123");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expect(page.locator(".teamgrid")).toContainText("Recruiter Two");

  // Sign out and sign in as Recruiter Two
  await page.getByRole("button", { name: "Sign out" }).first().click();
  await expect(page.getByLabel("Work email")).toBeVisible();
  await page.getByLabel("Work email").fill("recruiter2@example.test");
  await page.getByLabel("Password").fill("recruiter-pass-123");
  await page.getByRole("button", { name: "Sign in to workspace" }).click();
  await expect(page.getByRole("button", { name: "Two-factor authentication" }).first()).toBeVisible();

  // Enable phone 2FA via modal
  await page.getByRole("button", { name: "Two-factor authentication" }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator(".qr-img")).toBeVisible();
  const secret = (await dialog.locator("#mfa-secret").textContent()).trim();
  const step = Math.floor(Date.now() / 30000);
  await dialog.getByLabel("Enter the 6-digit OTP shown on your phone").fill(totpAtStep(secret, step));
  await dialog.getByRole("button", { name: "Verify & enable 2FA" }).click();
  await expect(dialog.locator(".backup-codes code")).toHaveCount(8);
  const backupCode = (await dialog.locator(".backup-codes code").first().textContent()).trim();
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).not.toBeVisible();

  // Sign out and verify 2FA OTP prompt blocks access until verified
  await page.getByRole("button", { name: "Sign out" }).first().click();
  await page.getByLabel("Work email").fill("recruiter2@example.test");
  await page.getByLabel("Password").fill("recruiter-pass-123");
  await page.getByRole("button", { name: "Sign in to workspace" }).click();
  await expect(page.getByLabel("Authenticator OTP or backup code")).toBeVisible();
  await page.getByLabel("Authenticator OTP or backup code").fill(backupCode);
  await page.getByRole("button", { name: "Verify & sign in" }).click();
  await expect(page.getByRole("heading", { name: /Let’s move things forward/ })).toBeVisible();

  // Admin signs in and deletes Recruiter Two cleanly
  await page.getByRole("button", { name: "Sign out" }).first().click();
  await login(page, "admin@example.test", "/team");
  const recruiterCard = page.locator(".teamcard").filter({ hasText: "Recruiter Two" });
  await expect(recruiterCard).toContainText("2FA: On");
  await recruiterCard.getByRole("button", { name: "Edit account & access" }).click();
  const editDialog = page.getByRole("dialog");
  await editDialog.getByRole("button", { name: "Delete account" }).click();
  await editDialog.getByRole("button", { name: "Confirm delete account" }).click();
  await expect(editDialog).not.toBeVisible();
  await expect(page.locator(".teamgrid")).not.toContainText("Recruiter Two");
  expect(errors).toEqual([]);
});

test("follow-up notification bell, live alert banner, quick done and mark read", async ({
  page,
}) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page, "admin@example.test", "/leads");

  const toLocalInput = (ms) => {
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  // Create a follow-up that just became due (2 minutes ago)
  await page.getByRole("button", { name: "New lead" }).click();
  await page.getByLabel("Contact person").fill("Immediate Due Client");
  await page.getByLabel("Next follow-up").fill(toLocalInput(Date.now() - 2 * 60000));
  await page.getByRole("button", { name: "Create lead" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();

  await expect(page.locator("#alert-banner")).toBeVisible();
  await expect(page.locator("#alert-banner")).toContainText("Immediate Due Client");
  await expect(page.locator("#notif-badge")).toBeVisible();

  // Create a follow-up coming up in 40 minutes with custom 1 hr + 45 min reminders
  await page.getByRole("button", { name: "New lead" }).click();
  await page.getByLabel("Contact person").fill("Upcoming Soon Client");
  await page.getByLabel("Next follow-up").fill(toLocalInput(Date.now() + 40 * 60000));
  await page.locator('[data-rem-min="60"]').click();
  await page.locator("#fu-rem-custom-min").fill("45");
  await page.locator("#fu-rem-add-btn").click();
  await expect(page.locator("#fu-rem-summary")).toContainText("1h before, 45m before, 15m before");
  await page.getByRole("button", { name: "Create lead" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();

  // Open bell panel and inspect both alerts + complete the due one directly
  await page.getByRole("button", { name: "Follow-up notifications" }).click();
  const panel = page.locator("#notif-panel");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Immediate Due Client");
  await expect(panel).toContainText("Upcoming Soon Client");
  await panel.locator("[data-followup]").filter({ hasText: "Immediate Due Client" }).getByRole("button", { name: /Done/ }).click();
  await expect(panel.locator("[data-followup]").filter({ hasText: "Immediate Due Client" })).toHaveCount(0);
  await expect(panel.locator("[data-followup]").filter({ hasText: "Upcoming Soon Client" })).toHaveCount(1);

  // Mark remaining upcoming notification as read
  await panel.getByRole("button", { name: "Mark all read" }).click();
  await expect(page.locator("#notif-badge")).toBeHidden();

  // Admin can view live database storage meter on Overview and open storage breakdown modal
  await page.locator('nav [data-page="Overview"]').click();
  await expect(page.locator(".storage-panel")).toContainText("Database storage");
  await page.getByRole("button", { name: "Database storage usage" }).click();
  const storageDialog = page.getByRole("dialog");
  await expect(storageDialog).toContainText("What is using storage");
  await expect(storageDialog).toContainText("Leads");
  await storageDialog.getByRole("button", { name: "Close dialog" }).click();
  expect(errors).toEqual([]);
});

test("password eye toggle and delete button in edit lead work", async ({
  page,
}) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto("/leads");
  const pwInput = page.getByLabel("Password", { exact: true });
  await pwInput.fill("browser-test-password");
  await expect(pwInput).toHaveAttribute("type", "password");
  await page.getByRole("button", { name: "Show value" }).click();
  await expect(pwInput).toHaveAttribute("type", "text");
  await page.getByRole("button", { name: "Hide value" }).click();
  await expect(pwInput).toHaveAttribute("type", "password");

  await page.getByLabel("Work email", { exact: true }).fill("admin@example.test");
  await page.getByRole("button", { name: "Sign in to workspace" }).click();
  await expect(page.locator(".layout")).toBeVisible();

  // Check eye toggle inside Change Password dialog too
  await page.getByRole("button", { name: "Change password" }).first().click();
  const pwDialog = page.getByRole("dialog");
  await expect(pwDialog.getByRole("button", { name: "Show value" })).toHaveCount(3);
  await pwDialog.getByRole("button", { name: "Show value" }).first().click();
  await expect(pwDialog.getByLabel("Current password")).toHaveAttribute("type", "text");
  await pwDialog.getByRole("button", { name: "Close dialog" }).click();

  // Create a lead and delete it via Edit lead -> Delete lead -> Confirm delete
  await page.getByRole("button", { name: "New lead" }).click();
  await page.getByLabel("Contact person").fill("Lead To Delete Permanently");
  await page.getByRole("button", { name: "Create lead" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expect(page.locator("#lead-table")).toContainText("Lead To Delete Permanently");

  await page.locator("#lead-table").getByRole("button", { name: "Lead To Delete Permanently" }).click();
  const editDialog = page.getByRole("dialog");
  await expect(editDialog.getByRole("button", { name: "Archive lead" })).toBeVisible();
  await editDialog.getByRole("button", { name: "Delete lead" }).click();
  await editDialog.getByRole("button", { name: "Confirm delete" }).click();
  await expect(editDialog).not.toBeVisible();
  await expect(page.locator("#lead-table")).not.toContainText("Lead To Delete Permanently");

  // Verify live total lead count bar and owner chip filtering
  await expect(page.locator("#lead-count-bar")).toContainText("Total leads:");
  await page.locator("#lead-count-bar").getByRole("button", { name: /^Test Sales \(/ }).click();
  await expect(page.locator("#lead-count-bar")).toContainText("Total leads for Test Sales:");
  expect(errors).toEqual([]);
});

test("optional contact person and full lead field customization (add, rename, mandatory, remove)", async ({
  page,
}) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page, "admin@example.test", "/leads");

  // Create lead without filling Contact person
  await page.getByRole("button", { name: "New lead" }).click();
  await page.getByLabel("Company", { exact: true }).fill("No Contact Corp");
  await page.getByRole("button", { name: "Create lead" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expect(page.locator("#lead-table")).toContainText("No Contact Corp");

  // Customize standard + custom fields
  await page.getByRole("button", { name: /Fields/ }).click();
  const dialog = page.getByRole("dialog");
  const companyRow = dialog.locator('[data-std-row="company"]');
  await companyRow.locator(".cf-name-input").fill("Client Org");
  await companyRow.getByLabel("Mandatory").check();
  await dialog.locator('[data-std-row="source"]').getByRole("button", { name: "Delete" }).click();
  await dialog.getByRole("button", { name: "Save field settings" }).click();
  await expect(dialog).not.toBeVisible();

  // Add a mandatory custom field then rename it
  await page.getByRole("button", { name: /Fields/ }).click();
  await dialog.getByLabel("New custom field name").fill("Budget");
  await dialog.locator("#new-custom-field-form").getByLabel("Mandatory").check();
  await dialog.locator("#new-custom-field-form").getByRole("button", { name: /Add/ }).click();

  const cfRow = dialog.locator("#cf-mgr-list [data-cf-row]").last();
  await expect(cfRow.locator(".cf-name-input")).toHaveValue("Budget");
  await cfRow.locator(".cf-name-input").fill("Est Budget");
  await cfRow.getByRole("button", { name: "Save" }).click();
  await expect(
    dialog.locator("#cf-mgr-list [data-cf-row]").last().locator(".cf-name-input"),
  ).toHaveValue("Est Budget");
  await dialog.getByRole("button", { name: "Close dialog" }).click();

  // Open New lead and confirm Client Org *, hidden Source, and Est Budget * appear cleanly
  await page.getByRole("button", { name: "New lead" }).click();
  const leadDialog = page.getByRole("dialog");
  await expect(leadDialog.getByLabel("Client Org *")).toBeVisible();
  await expect(leadDialog.getByLabel("Est Budget *")).toBeVisible();
  await expect(leadDialog.locator('[name="source"]')).toHaveCount(0);
  await leadDialog.getByLabel("Client Org *").fill("Customized Lead Ltd");
  await leadDialog.getByLabel("Est Budget *").fill("50000");
  await leadDialog.getByRole("button", { name: "Create lead" }).click();
  await expect(leadDialog).not.toBeVisible();
  await expect(page.locator("#lead-table")).toContainText("Customized Lead Ltd");

  // Clean up test-specific mandatory custom field & Company required flag so later tests keep clean defaults
  await page.getByRole("button", { name: /Fields/ }).click();
  await dialog.locator('[data-std-row="company"]').getByLabel("Mandatory").uncheck();
  await dialog.locator('[data-std-row="company"]').locator(".cf-name-input").fill("Company");
  await dialog.locator('[data-std-row="source"]').getByRole("button", { name: "Restore" }).click();
  await dialog.getByRole("button", { name: "Save field settings" }).click();
  await expect(dialog).not.toBeVisible();
  await page.getByRole("button", { name: /Fields/ }).click();
  await dialog.locator("#cf-mgr-list [data-cf-row]").last().getByRole("button", { name: "Delete" }).click();
  await dialog.getByRole("button", { name: "Close dialog" }).click();
  expect(errors).toEqual([]);
});

test("won popup opens automatically on Won transition for Recruitment (with resume & custom fields) and BGV (with 23 checks & live total)", async ({
  page,
}) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page, "admin@example.test", "/leads");

  // 1) Recruitment lead moved to Won via Pipeline dropdown triggers Recruitment Won popup
  await page.getByRole("button", { name: "New lead" }).click();
  await page.getByLabel("Contact person").fill("Recruit Won Candidate");
  await page.getByRole("dialog").getByLabel("Service").selectOption("Recruitment");
  await page.getByRole("button", { name: "Create lead" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();

  await page.locator('nav [data-page="Pipeline"]').click();
  await page.getByLabel("Stage for Recruit Won Candidate").selectOption("Won");

  const wonDialog = page.getByRole("dialog");
  await expect(wonDialog).toContainText("DEAL WON HANDOVER · RECRUITMENT");
  await wonDialog.getByLabel("Final deal percentage (%)").fill("8.33");
  await wonDialog.getByLabel("Replacement period").fill("90 days");
  await wonDialog.getByLabel("Assigned manager").fill("Test Admin");
  await wonDialog.getByLabel("Working start date").fill("2026-12-20");
  await wonDialog.locator("#won-resume-input").setInputFiles({
    name: "resume.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.4\n"),
  });
  await expect(wonDialog.locator("#won-resume-status")).toContainText("resume.pdf");

  // Add custom field directly inside Won form and make it mandatory
  await wonDialog.locator("#won-add-cf-toggle").click();
  await wonDialog.getByLabel("New Won field name").fill("CTC Offered");
  await wonDialog.locator("#won-add-cf-box").getByLabel("Mandatory").check();
  await wonDialog.locator("#won-save-cf-btn").click();
  await wonDialog.getByLabel("CTC Offered *").fill("12 LPA");
  await wonDialog.getByRole("button", { name: "Save Won details" }).click();
  await expect(wonDialog).not.toBeVisible();

  // Reopen Recruitment lead and confirm Won summary & Resume button appear
  await page.locator('nav [data-page="Leads"]').click();
  await page.locator("#lead-table").getByRole("button", { name: "Recruit Won Candidate" }).click();
  await expect(page.getByRole("dialog")).toContainText("Deal %: 8.33%");
  await expect(page.getByRole("dialog")).toContainText("resume.pdf");
  await page.getByRole("dialog").getByRole("button", { name: "Close dialog" }).click();

  // 2) BGV lead saved directly as Won pops BGV Won form with all 23 checks & live total sum
  await page.getByRole("button", { name: "New lead" }).click();
  await page.getByLabel("Contact person").fill("BGV Enterprise Client");
  await page.getByRole("dialog").getByLabel("Service").selectOption("BGV");
  await page.getByRole("dialog").getByLabel("Stage").selectOption("Won");
  await page.getByRole("button", { name: "Create lead" }).click();

  await expect(wonDialog).toContainText("DEAL WON HANDOVER · BGV");
  await expect(wonDialog.locator("[data-bgv-row]")).toHaveCount(23);
  await wonDialog.getByLabel("Final deal percentage (%)").fill("15");
  await wonDialog.getByLabel("Price for Address Verification").fill("500");
  await wonDialog.getByLabel("Price for Police Verification").fill("750");
  await expect(wonDialog.locator("#bgv-selected-count")).toHaveText("2");
  await expect(wonDialog.locator("#bgv-checks-total")).toContainText("1,250");
  await wonDialog.getByRole("button", { name: "Save Won details" }).click();
  await expect(wonDialog).not.toBeVisible();

  await page.locator("#lead-table").getByRole("button", { name: "BGV Enterprise Client" }).click();
  await expect(page.getByRole("dialog")).toContainText("2 checks");
  await expect(page.getByRole("dialog")).toContainText("1,250");
  expect(errors).toEqual([]);
});

test("Website Leads page isolates Wix submissions by website and triggers notification", async ({
  page,
}) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page, "admin@example.test", "/");

  await page.locator('nav [data-page="Website Leads"]').click();
  await expect(page).toHaveURL(/\/website-leads$/);
  await expect(page.getByRole("heading", { name: "Website leads." })).toBeVisible();

  const wixSetupBtn = page.locator('[data-action="toggle-wix-setup"]');
  if ((await page.locator('input[name="name_0"]').count()) === 0) {
    await wixSetupBtn.click();
  }

  // Rename Website 1 & Website 2 and save
  await page.locator('input[name="name_0"]').fill("Site Alpha");
  await page.locator('input[name="name_1"]').fill("Site Beta");
  await page.getByRole("button", { name: "Save website settings" }).click();
  await expect(page.locator("#toast")).toContainText("Website settings saved");

  // Trigger a test lead on Site Alpha
  await page.locator('[data-test-website="site_1"]').click();
  await expect(page.locator("#lead-table")).toContainText("Test Website Lead");
  await expect(page.locator("#lead-table")).toContainText("Site Alpha");

  // Notification badge and panel show the new website lead
  await expect(page.locator("#notif-badge")).toBeVisible();
  await page.locator('[data-action="notifications"]').click();
  await expect(page.locator("#notif-panel")).toContainText("New website leads");
  await expect(page.locator("#notif-panel")).toContainText("Site Alpha");

  // Filtering by Site Beta hides Site Alpha lead
  await page.locator('[data-website-chip="site_2"]').click();
  await expect(page.locator("#lead-table")).not.toContainText("Test Website Lead");
  await page.locator('[data-website-chip="site_1"]').click();
  await expect(page.locator("#lead-table")).toContainText("Test Website Lead");

  // Live alert banner popup & Home page (Overview) also show the website lead
  await expect(page.locator("#alert-banner")).toBeVisible();
  await expect(page.locator("#alert-banner")).toContainText("Site Alpha");
  await page.locator('nav [data-page="Overview"]').click();
  await expect(page.locator(".home-web-panel")).toContainText("Test Website Lead");
  await expect(page.locator(".home-web-panel")).toContainText("Site Alpha");

  // Log in as sales recruiter: previewing & closing with X does NOT claim; clicking Claim lead claims it
  await page.locator('[data-action="logout"]').first().click();
  await login(page, "sales@example.test", "/website-leads");
  await page.locator("#lead-table").getByRole("button", { name: "Test Website Lead" }).click();
  const previewDialog = page.getByRole("dialog");
  await expect(previewDialog.locator("#claim-lead-btn")).toBeVisible();
  await previewDialog.getByRole("button", { name: "Close dialog" }).click();
  await expect(page.locator("#lead-table")).toContainText("Unclaimed");

  await page.locator("#lead-table").getByRole("button", { name: "Test Website Lead" }).click();
  await page.getByRole("dialog").locator("#claim-lead-btn").click();
  await expect(page.locator("#toast")).toContainText("Lead claimed");
  await page.getByRole("dialog").getByRole("button", { name: "Close dialog" }).click();
  await expect(page.locator("#lead-table")).not.toContainText("Unclaimed");

  // Follow-ups tab shows recruiter's own follow-ups filter and Unclaimed follow-ups filter
  await page.locator('nav [data-page="Follow-ups"]').click();
  await expect(page.locator('[data-followup-scope="mine"]')).toBeVisible();
  await expect(page.locator('[data-followup-scope="unclaimed"]')).toBeVisible();
  await expect(page.locator('[data-followup-urgency="overdue"]')).toBeVisible();
  await page.locator('[data-followup-scope="unclaimed"]').click();
  await expect(page.locator('[data-followup-scope="unclaimed"]')).toHaveClass(/active/);

  // Leads tab: inline stage change, bulk select bar, and WhatsApp template picker
  await page.locator('nav [data-page="Leads"]').click();
  const firstRow = page.locator("#lead-table tbody tr").first();
  await firstRow.locator(".lead-select-cb").check();
  await expect(page.locator("#bulk-action-bar")).toBeVisible();
  await page.locator("#bulk-clear-btn").click();
  await expect(page.locator("#bulk-action-bar")).toBeHidden();
  await page.locator('[data-open-tpl]').first().click();
  const tplDialog = page.getByRole("dialog");
  await expect(tplDialog.locator(".tpl-chip").first()).toBeVisible();
  await tplDialog.locator(".tpl-chip").nth(1).click();
  await expect(tplDialog.locator("#tpl-message")).not.toHaveValue("");
  await tplDialog.getByRole("button", { name: "Close dialog" }).click();

  expect(errors).toEqual([]);
});
