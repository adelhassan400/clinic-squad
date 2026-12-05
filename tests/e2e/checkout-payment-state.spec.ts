import { test, expect, authHeaders, loginInBrowser } from "./fixtures";

// Payment state lives on patient.paymentStatus, never on patient.status.
// These tests drive the real screens so a regression shows up as a broken
// button rather than as a TypeScript error.

let sequence = 0;

function uniquePhone() {
  sequence += 1;
  return `011${String(Date.now()).slice(-5)}${String(sequence).padStart(2, "0")}`;
}

async function createRegisteredPatient(
  api: any,
  token: string,
  clinicId: string,
  name: string,
) {
  const response = await api.post(`/api/clinics/${clinicId}/patients`, {
    headers: authHeaders(token),
    data: { name, phone: uniquePhone(), age: 30 },
  });
  expect(response.status()).toBe(201);
  return response.json();
}

// Records the money on the visit without moving the visit status. This is the
// state the old screens got wrong: the payment is already taken, but
// patient.status still reads "registered". Payment decisions must follow
// patient.paymentStatus, so every button below has to treat this visit as paid.
async function recordPayment(api: any, token: string, clinicId: string, patientId: string) {
  const response = await api.patch(`/api/clinics/${clinicId}/patients/${patientId}`, {
    headers: authHeaders(token),
    data: { paymentStatus: "paid", paymentMethod: "cash", paymentAmount: 200 },
  });
  expect(response.status()).toBe(200);
  const body = await response.json();
  expect(body.paymentStatus).toBe("paid");
  expect(body.status).toBe("registered");
  return body;
}

async function openAsAdmin(page: any) {
  await loginInBrowser(page);
  await expect(page).toHaveURL(/\/dashboard$/);
}

test.describe("Checkout payment state", () => {
  test("an unpaid visit offers Mark paid and blocks Send to queue", async ({ api, clinicAdmin, page }) => {
    const patient = await createRegisteredPatient(
      api,
      clinicAdmin.token,
      clinicAdmin.clinicId,
      `Synthetic Unpaid ${Date.now()}`,
    );

    await openAsAdmin(page);
    await page.goto("/checkout");

    await expect(page.getByTestId(`checkout-row-${patient.id}`)).toBeVisible();
    await expect(page.getByTestId(`mark-paid-${patient.id}`)).toBeEnabled();
    await expect(page.getByTestId(`send-to-queue-${patient.id}`)).toBeDisabled();
  });

  test("marking a visit paid flips Mark paid and unlocks Send to queue", async ({ api, clinicAdmin, page }) => {
    const patient = await createRegisteredPatient(
      api,
      clinicAdmin.token,
      clinicAdmin.clinicId,
      `Synthetic Payable ${Date.now()}`,
    );

    await openAsAdmin(page);
    await page.goto("/checkout");

    const markPaid = page.getByTestId(`mark-paid-${patient.id}`);
    const sendToQueue = page.getByTestId(`send-to-queue-${patient.id}`);
    await expect(markPaid).toBeEnabled();
    const unpaidLabel = (await markPaid.innerText()).trim();

    await markPaid.click();
    await page.getByTestId("button-confirm-payment").click();

    // The receipt dialog opens over the page; close it before reading the row.
    await page.keyboard.press("Escape");

    await expect(markPaid).toBeDisabled();
    await expect(sendToQueue).toBeEnabled();
    const paidLabel = (await markPaid.innerText()).trim();
    expect(paidLabel).not.toBe(unpaidLabel);
  });

  test("a paid visit leaves checkout once it is sent to the queue", async ({ api, clinicAdmin, page }) => {
    const patient = await createRegisteredPatient(
      api,
      clinicAdmin.token,
      clinicAdmin.clinicId,
      `Synthetic Queueable ${Date.now()}`,
    );
    await recordPayment(api, clinicAdmin.token, clinicAdmin.clinicId, patient.id);

    await openAsAdmin(page);
    await page.goto("/checkout");

    const sendToQueue = page.getByTestId(`send-to-queue-${patient.id}`);
    await expect(sendToQueue).toBeEnabled();
    page.on("dialog", (dialog) => void dialog.accept());
    await sendToQueue.click();

    await expect(page.getByTestId(`checkout-row-${patient.id}`)).toHaveCount(0);
  });

  test("the paid counter only unlocks bulk check-in for a paid visit", async ({ api, clinicAdmin, page }) => {
    const stamp = Date.now();
    const unpaid = await createRegisteredPatient(
      api,
      clinicAdmin.token,
      clinicAdmin.clinicId,
      `Synthetic Bulk Unpaid ${stamp}`,
    );
    const paid = await createRegisteredPatient(
      api,
      clinicAdmin.token,
      clinicAdmin.clinicId,
      `Synthetic Bulk Paid ${stamp}`,
    );
    await recordPayment(api, clinicAdmin.token, clinicAdmin.clinicId, paid.id);

    await openAsAdmin(page);
    await page.goto("/patients");
    await page.getByTestId("input-search").fill("Synthetic Bulk");

    const bulkCheckIn = page.getByTestId("button-bulk-checkin");
    await expect(page.getByTestId(`patient-row-${unpaid.id}`)).toBeVisible();
    await expect(page.getByTestId(`patient-row-${paid.id}`)).toBeVisible();

    await page.getByTestId(`select-patient-${unpaid.id}`).click();
    await expect(bulkCheckIn).toBeDisabled();

    await page.getByTestId(`select-patient-${paid.id}`).click();
    await expect(bulkCheckIn).toBeEnabled();
  });
});
