import assert from "node:assert/strict";
import { chmod, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { runApply } from "../src/apply.js";
import { parseCliArgs } from "../src/cli.js";
import { CareerOpsError } from "../src/errors.js";
import {
  buildGreenhouseMultipartBody,
  createGreenhouseConsent,
  greenhouseAttemptStatus,
  greenhouseConsentStatement,
  greenhouseConsentStatus,
  greenhouseSendStatement,
  fetchGreenhouseFormSchema,
  greenhouseFormEndpoint,
  greenhouseSubmitEndpoint,
  inspectGreenhouseForm,
  prepareGreenhouseManifest,
  revalidateGreenhouseForm,
  reserveGreenhouseDispatch,
  sendGreenhouseApplication,
  verifyGreenhouseConsentForDispatch,
} from "../src/greenhouse-submission.js";
import { normalizeGreenhouseBoard } from "../src/jobs.js";
import { Ledger } from "../src/ledger.js";
import { validateProfile } from "../src/validation.js";
import { openWorkspace } from "../src/workspace.js";
import { fixtureJson, removeTemporaryWorkspace, temporaryWorkspace } from "./helpers.js";

function publicJob(): Record<string, unknown> {
  return {
    id: 42,
    title: "Platform Engineer",
    absolute_url: "https://boards.greenhouse.io/exampleboard/jobs/42",
    location: { name: "San Francisco, California, United States" },
    departments: [{ name: "Engineering" }],
    content: "<p>Build TypeScript and Node.js platform services with Docker, PostgreSQL, and AWS. Document operating practices, improve reliable developer systems, collaborate with engineering teams, and maintain thoughtful production tools across the United States.</p>",
  };
}

function ordinaryForm(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 42,
    title: "Platform Engineer",
    questions: [
      { label: "First Name", required: true, fields: [{ name: "first_name", type: "input_text" }] },
      { label: "Last Name", required: true, fields: [{ name: "last_name", type: "input_text" }] },
      { label: "Email", required: true, fields: [{ name: "email", type: "input_text" }] },
      { label: "Phone", required: false, fields: [{ name: "phone", type: "input_text" }] },
      {
        label: "Resume",
        required: true,
        fields: [
          { name: "resume", type: "input_file" },
          { name: "resume_text", type: "textarea" },
        ],
      },
      {
        label: "Cover Letter",
        required: false,
        fields: [
          { name: "cover_letter", type: "input_file" },
          { name: "cover_letter_text", type: "textarea" },
        ],
      },
    ],
    ...overrides,
  };
}

async function setupPacket(): Promise<{
  root: string;
  workspace: Awaited<ReturnType<typeof openWorkspace>>;
  ledger: Ledger;
  packetId: string;
}> {
  const root = await temporaryWorkspace();
  const workspace = await openWorkspace(root);
  const ledger = new Ledger(workspace.databasePath);
  const profile = validateProfile(await fixtureJson("profile.synthetic.json"));
  ledger.createProfileVersion(profile, "/external/profile.synthetic.json");
  const raw = publicJob();
  const job = normalizeGreenhouseBoard("exampleboard", { jobs: [raw] }, "2025-01-01T00:00:00.000Z")[0];
  assert.ok(job !== undefined);
  ledger.createJobSnapshots([{ job, raw }]);
  const packet = await runApply(ledger, workspace, { kind: "greenhouse-snapshot", boardToken: "exampleboard", jobId: "42" });
  assert.equal(packet.packet.match.eligible, true);
  return { root, workspace, ledger, packetId: packet.packet.packetId };
}

async function withSetup(
  callback: (context: Awaited<ReturnType<typeof setupPacket>>) => Promise<void>,
): Promise<void> {
  const context = await setupPacket();
  try {
    await callback(context);
  } finally {
    context.ledger.close();
    await removeTemporaryWorkspace(context.root);
  }
}

function restoreTtyProperty(stream: object, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor === undefined) {
    Reflect.deleteProperty(stream, "isTTY");
  } else {
    Object.defineProperty(stream, "isTTY", descriptor);
  }
}

/** Test-only terminal facade; production consent always checks the real TTY. */
async function withTtyState<T>(isTTY: boolean, callback: () => Promise<T>): Promise<T> {
  const stdinDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const stdoutDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: isTTY, configurable: true });
  Object.defineProperty(process.stdout, "isTTY", { value: isTTY, configurable: true });
  try {
    return await callback();
  } finally {
    restoreTtyProperty(process.stdin, stdinDescriptor);
    restoreTtyProperty(process.stdout, stdoutDescriptor);
  }
}

async function withInteractiveTty<T>(callback: () => Promise<T>): Promise<T> {
  return withTtyState(true, callback);
}

function mockFormFetch(schema: Record<string, unknown>, calls: Array<{ input: string; init: RequestInit | undefined }>): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ input: String(input), init });
    return new Response(JSON.stringify(schema), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

async function prepareOrdinaryManifest(context: Awaited<ReturnType<typeof setupPacket>>): Promise<{ formId: string; manifestId: string; dataPath: string }> {
  const calls: Array<{ input: string; init: RequestInit | undefined }> = [];
  const inspected = await inspectGreenhouseForm(context.ledger, context.workspace, context.packetId, mockFormFetch(ordinaryForm(), calls));
  assert.equal(inspected.safetyStatus, "preparable");
  const resumePath = join(context.root, "resume.pdf");
  const dataPath = join(context.root, "application-data.json");
  await writeFile(resumePath, "%PDF-1.7\nsynthetic resume\n", { mode: 0o600 });
  await writeFile(dataPath, JSON.stringify({
    schemaVersion: 1,
    answers: {
      first_name: "Synthetic",
      last_name: "Candidate",
      email: "synthetic.candidate@example.test",
      phone: "415-555-0100",
    },
    attachments: { resume: resumePath },
  }), { mode: 0o600 });
  const prepared = await prepareGreenhouseManifest(context.ledger, context.workspace, inspected.formSnapshotId, dataPath);
  return { formId: inspected.formSnapshotId, manifestId: prepared.manifestId, dataPath };
}

test("Greenhouse inspect uses only the exact anonymous public schema GET and prepare freezes private data outside SQLite", async () => {
  await withSetup(async (context) => {
    const calls: Array<{ input: string; init: RequestInit | undefined }> = [];
    const inspected = await inspectGreenhouseForm(context.ledger, context.workspace, context.packetId, mockFormFetch(ordinaryForm(), calls));
    assert.equal(calls.length, 1);
    const first = calls[0];
    assert.ok(first !== undefined);
    assert.equal(first.input, greenhouseFormEndpoint("exampleboard", "42"));
    assert.equal(first.init?.method, undefined);
    assert.equal(first.init?.credentials, "omit");
    assert.equal(first.init?.redirect, "error");
    assert.equal(new Headers(first.init?.headers).has("authorization"), false);
    assert.equal(new Headers(first.init?.headers).has("cookie"), false);
    await assert.rejects(
      () => fetchGreenhouseFormSchema("exampleboard", "42", (async () => new Response("", { status: 302, headers: { location: "https://other.example" } })) as typeof fetch),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FORM_FETCH_FAILED",
    );
    await assert.rejects(
      () => fetchGreenhouseFormSchema("exampleboard", "42", (async () => new Response("{}", { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FORM_FETCH_FAILED",
    );
    await assert.rejects(
      () => fetchGreenhouseFormSchema("exampleboard", "42", (async () => new Response("{}", { status: 200, headers: { "content-type": "application/json", "content-length": "1000001" } })) as typeof fetch),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FORM_FETCH_FAILED",
    );
    assert.equal(inspected.safetyStatus, "preparable");
    assert.deepEqual(inspected.requiredFieldNames, ["email", "first_name", "last_name", "resume", "resume_text"]);
    const current = await revalidateGreenhouseForm(context.ledger, context.workspace, inspected.formSnapshotId, mockFormFetch(ordinaryForm(), []));
    assert.equal(current.schemaMatches, true);
    const changedCurrentForm = ordinaryForm({ title: "Changed Platform Engineer" });
    await assert.rejects(
      () => revalidateGreenhouseForm(context.ledger, context.workspace, inspected.formSnapshotId, mockFormFetch(changedCurrentForm, [])),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_MANIFEST_INVALID",
    );
    const payForm = ordinaryForm({ pay_input_ranges: [{ min_cents: 12000000, max_cents: 16000000, currency_type: "USD" }] });
    const payInspected = await inspectGreenhouseForm(context.ledger, context.workspace, context.packetId, mockFormFetch(payForm, []));
    await revalidateGreenhouseForm(context.ledger, context.workspace, payInspected.formSnapshotId, mockFormFetch(payForm, []));
    await assert.rejects(
      () => revalidateGreenhouseForm(
        context.ledger,
        context.workspace,
        payInspected.formSnapshotId,
        mockFormFetch(ordinaryForm({ pay_input_ranges: [{ min_cents: 13000000, max_cents: 17000000, currency_type: "USD" }] }), []),
      ),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_MANIFEST_INVALID",
    );

    const resumePath = join(context.root, "resume.pdf");
    const dataPath = join(context.root, "application-data.json");
    await writeFile(resumePath, "%PDF-1.7\nsynthetic resume\n", { mode: 0o600 });
    await writeFile(dataPath, JSON.stringify({
      schemaVersion: 1,
      answers: {
        first_name: "Synthetic",
        last_name: "Candidate",
        email: "synthetic.candidate@example.test",
        phone: "415-555-0100",
      },
      attachments: { resume: resumePath },
    }), { mode: 0o600 });
    const prepared = await prepareGreenhouseManifest(context.ledger, context.workspace, inspected.formSnapshotId, dataPath);
    assert.match(prepared.manifestId, /^manifest_/u);
    const incompleteDataPath = join(context.root, "incomplete-data.json");
    await writeFile(incompleteDataPath, JSON.stringify({
      schemaVersion: 1,
      answers: { first_name: "Synthetic", email: "private.error@example.test" },
    }), { mode: 0o600 });
    await assert.rejects(
      () => prepareGreenhouseManifest(context.ledger, context.workspace, inspected.formSnapshotId, incompleteDataPath),
      (error: unknown) => {
        assert.ok(error instanceof CareerOpsError);
        assert.equal(error.code, "GREENHOUSE_MANIFEST_INVALID");
        assert.doesNotMatch(`${error.message}${JSON.stringify(error.details)}`, /private\.error@example\.test|Synthetic/u);
        return true;
      },
    );
    const invalidTextAttachment = join(context.root, "invalid-resume.txt");
    const invalidAttachmentDataPath = join(context.root, "invalid-attachment-data.json");
    await writeFile(invalidTextAttachment, Buffer.from([0xff, 0xfe, 0xfd]), { mode: 0o600 });
    await writeFile(invalidAttachmentDataPath, JSON.stringify({
      schemaVersion: 1,
      answers: { first_name: "Synthetic", last_name: "Candidate", email: "invalid.attachment@example.test" },
      attachments: { resume: invalidTextAttachment },
    }), { mode: 0o600 });
    await assert.rejects(
      () => prepareGreenhouseManifest(context.ledger, context.workspace, inspected.formSnapshotId, invalidAttachmentDataPath),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_MANIFEST_INVALID",
    );

    const manifestPath = join(context.workspace.submissionManifestsPath, `${prepared.manifestId}.json`);
    const privateManifest = await readFile(manifestPath, "utf8");
    assert.match(privateManifest, /synthetic\.candidate@example\.test/u);
    const ledgerText = JSON.stringify(
      context.ledger.db.prepare("SELECT * FROM greenhouse_manifests").all(),
    ) + JSON.stringify(context.ledger.getAuditEvents());
    assert.doesNotMatch(ledgerText, /synthetic\.candidate@example\.test|Synthetic|415-555-0100/u);
    assert.doesNotMatch(ledgerText, /resume\.pdf/u);

    const body = await buildGreenhouseMultipartBody(context.ledger, context.workspace, prepared.manifestId);
    assert.equal(body.endpoint, greenhouseSubmitEndpoint("exampleboard", "42"));
    assert.equal(body.body.get("first_name"), "Synthetic");
    assert.equal(body.body.get("email"), "synthetic.candidate@example.test");
    const resume = body.body.get("resume");
    assert.ok(resume instanceof Blob);
    // A replacement with a much larger file must be rejected from descriptor
    // metadata before multipart construction reads/allocates its content.
    await writeFile(resumePath, Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(10 * 1024 * 1024)]), { mode: 0o600 });
    await assert.rejects(
      () => buildGreenhouseMultipartBody(context.ledger, context.workspace, prepared.manifestId),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_MANIFEST_INVALID",
    );
    if (process.platform !== "win32") {
      await chmod(manifestPath, 0o644);
      await assert.rejects(
        () => buildGreenhouseMultipartBody(context.ledger, context.workspace, prepared.manifestId),
        (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_MANIFEST_INVALID",
      );
    }
  });
});

test("Greenhouse inspection rejects a redirected workspace object before opening a public request", async () => {
  await withSetup(async (context) => {
    const calls: Array<{ input: string; init: RequestInit | undefined }> = [];
    const redirectedWorkspace = {
      ...context.workspace,
      submissionFormsPath: join(context.root, "redirected-forms"),
    };
    await assert.rejects(
      () => inspectGreenhouseForm(context.ledger, redirectedWorkspace, context.packetId, mockFormFetch(ordinaryForm(), calls)),
      (error: unknown) => error instanceof CareerOpsError && error.code === "WORKSPACE_ERROR",
    );
    assert.equal(calls.length, 0);
  });
});

test("Greenhouse inspection rejects a current detail that no longer matches the reviewed title or content", async () => {
  await withSetup(async (context) => {
    await assert.rejects(
      () => inspectGreenhouseForm(context.ledger, context.workspace, context.packetId, mockFormFetch(ordinaryForm({ title: "Senior Accountant" }), [])),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FORM_FETCH_FAILED",
    );
    await assert.rejects(
      () => inspectGreenhouseForm(context.ledger, context.workspace, context.packetId, mockFormFetch(ordinaryForm({ content: "<p>A different role description.</p>" }), [])),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FORM_FETCH_FAILED",
    );
    await assert.rejects(
      () => inspectGreenhouseForm(context.ledger, context.workspace, context.packetId, mockFormFetch(ordinaryForm({ id: Number.MAX_SAFE_INTEGER + 1 }), [])),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FORM_FETCH_FAILED",
    );
    assert.deepEqual(await readdir(context.workspace.submissionFormsPath), []);
  });
});

test("Greenhouse form and manifest artifact transactions compensate when an immutable ledger write fails", async () => {
  await withSetup(async (context) => {
    const originalCreateForm = context.ledger.createGreenhouseFormSnapshot;
    context.ledger.createGreenhouseFormSnapshot = () => {
      throw new Error("forced form ledger failure");
    };
    await assert.rejects(
      () => inspectGreenhouseForm(context.ledger, context.workspace, context.packetId, mockFormFetch(ordinaryForm(), [])),
      /forced form ledger failure/u,
    );
    assert.deepEqual(await readdir(context.workspace.submissionFormsPath), []);
    context.ledger.createGreenhouseFormSnapshot = originalCreateForm;

    const inspected = await inspectGreenhouseForm(context.ledger, context.workspace, context.packetId, mockFormFetch(ordinaryForm(), []));
    const resumePath = join(context.root, "resume.pdf");
    const dataPath = join(context.root, "application-data.json");
    await writeFile(resumePath, "%PDF-1.7\nsynthetic resume\n", { mode: 0o600 });
    await writeFile(dataPath, JSON.stringify({
      schemaVersion: 1,
      answers: { first_name: "Synthetic", last_name: "Candidate", email: "synthetic@example.test" },
      attachments: { resume: resumePath },
    }), { mode: 0o600 });
    const originalCreateManifest = context.ledger.createGreenhouseManifest;
    context.ledger.createGreenhouseManifest = () => {
      throw new Error("forced manifest ledger failure");
    };
    await assert.rejects(
      () => prepareGreenhouseManifest(context.ledger, context.workspace, inspected.formSnapshotId, dataPath),
      /forced manifest ledger failure/u,
    );
    assert.deepEqual(await readdir(context.workspace.submissionManifestsPath), []);
    context.ledger.createGreenhouseManifest = originalCreateManifest;
  });
});

test("Greenhouse consent is exact, tamper-evident, short lived, and submission makes no POST", async () => {
  await withSetup(async (context) => {
    const { manifestId } = await prepareOrdinaryManifest(context);
    const statement = greenhouseConsentStatement(manifestId);
    await withTtyState(false, () => assert.rejects(
      () => createGreenhouseConsent(context.ledger, context.workspace, manifestId, "10m", statement),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_CONSENT_INVALID",
    ));
    const created = await withInteractiveTty(() => createGreenhouseConsent(
      context.ledger,
      context.workspace,
      manifestId,
      "10m",
      statement,
      { now: new Date("2025-01-01T00:00:00.000Z") },
    ));
    const status = await greenhouseConsentStatus(context.ledger, context.workspace, created.consentId, new Date("2025-01-01T00:05:00.000Z"));
    assert.equal(status.state, "valid");
    const consentPath = join(context.workspace.submissionConsentsPath, `${created.consentId}.json`);
    const originalConsent = await readFile(consentPath, "utf8");
    const trailingSignature = JSON.parse(originalConsent) as { signature: string };
    trailingSignature.signature += "g";
    await writeFile(consentPath, `${JSON.stringify(trailingSignature)}\n`, { mode: 0o600 });
    await assert.rejects(
      () => greenhouseConsentStatus(context.ledger, context.workspace, created.consentId),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_CONSENT_INVALID",
    );
    await writeFile(consentPath, originalConsent, { mode: 0o600 });
    await verifyGreenhouseConsentForDispatch(
      context.ledger,
      context.workspace,
      created.consentId,
      greenhouseSendStatement(created.consentId),
      new Date("2025-01-01T00:05:00.000Z"),
    );
    const expired = await greenhouseConsentStatus(context.ledger, context.workspace, created.consentId, new Date("2025-01-01T00:11:00.000Z"));
    assert.equal(expired.state, "expired");
    await assert.rejects(
      () => verifyGreenhouseConsentForDispatch(context.ledger, context.workspace, created.consentId, greenhouseSendStatement(created.consentId), new Date("2025-01-01T00:11:00.000Z")),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_CONSENT_EXPIRED",
    );

    let fetchCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response("unexpected");
    }) as typeof fetch;
    try {
      await assert.rejects(
        () => sendGreenhouseApplication(context.ledger, context.workspace, created.consentId, "not an approval"),
        (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_CONSENT_INVALID",
      );
      await assert.rejects(
        () => sendGreenhouseApplication(context.ledger, context.workspace, created.consentId, greenhouseSendStatement(created.consentId)),
        (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_SUBMISSION_DISABLED",
      );
      assert.equal(fetchCalls, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }

    const manifestPath = join(context.workspace.submissionManifestsPath, `${manifestId}.json`);
    const originalManifest = await readFile(manifestPath, "utf8");
    const alteredManifest = JSON.parse(originalManifest) as { data: { answers: Record<string, string> } };
    alteredManifest.data.answers.email = "changed@example.test";
    await writeFile(manifestPath, `${JSON.stringify(alteredManifest)}\n`, { mode: 0o600 });
    await assert.rejects(
      () => greenhouseConsentStatus(context.ledger, context.workspace, created.consentId),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_MANIFEST_INVALID",
    );
    await writeFile(manifestPath, originalManifest, { mode: 0o600 });

    const tampered = JSON.parse(await readFile(consentPath, "utf8")) as Record<string, unknown>;
    tampered.endpoint = "https://boards-api.greenhouse.io/v1/boards/exampleboard/jobs/43";
    await writeFile(consentPath, `${JSON.stringify(tampered)}\n`, { mode: 0o600 });
    await assert.rejects(
      () => greenhouseConsentStatus(context.ledger, context.workspace, created.consentId),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_CONSENT_INVALID",
    );
  });
});

test("sensitive, custom, and changed Greenhouse schemas fail closed before application data is loaded", async () => {
  await withSetup(async (context) => {
    const sensitive = ordinaryForm({
      compliance: [{ type: "demographic" }],
      questions: [
        { label: "Race", required: false, fields: [{ name: "question_12", type: "multi_value_single_select" }] },
      ],
    });
    const inspected = await inspectGreenhouseForm(context.ledger, context.workspace, context.packetId, mockFormFetch(sensitive, []));
    assert.equal(inspected.safetyStatus, "manual-required");
    await assert.rejects(
      () => prepareGreenhouseManifest(context.ledger, context.workspace, inspected.formSnapshotId, join(process.cwd(), "this-path-is-never-read.json")),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FORM_UNSUPPORTED",
    );

    const unknownSection = ordinaryForm({
      future_sensitive_questions: [{ label: "Future prompt", required: false, fields: [{ name: "future_value", type: "input_text" }] }],
    });
    const unknownSectionInspection = await inspectGreenhouseForm(context.ledger, context.workspace, context.packetId, mockFormFetch(unknownSection, []));
    assert.equal(unknownSectionInspection.safetyStatus, "manual-required");
    await assert.rejects(
      () => prepareGreenhouseManifest(context.ledger, context.workspace, unknownSectionInspection.formSnapshotId, join(process.cwd(), "unknown-section-data-is-never-read.json")),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FORM_UNSUPPORTED",
    );

    const missingRequired = ordinaryForm();
    const missingRequiredQuestions = missingRequired.questions as Array<Record<string, unknown>>;
    const phoneQuestion = missingRequiredQuestions[3];
    assert.ok(phoneQuestion !== undefined);
    delete phoneQuestion.required;
    const missingRequiredInspection = await inspectGreenhouseForm(context.ledger, context.workspace, context.packetId, mockFormFetch(missingRequired, []));
    assert.equal(missingRequiredInspection.safetyStatus, "manual-required");

    const describedQuestion = ordinaryForm();
    const describedQuestions = describedQuestion.questions as Array<Record<string, unknown>>;
    const describedPhone = describedQuestions[3];
    assert.ok(describedPhone !== undefined);
    describedPhone.description = "A provider-added question description";
    const describedInspection = await inspectGreenhouseForm(context.ledger, context.workspace, context.packetId, mockFormFetch(describedQuestion, []));
    assert.equal(describedInspection.safetyStatus, "manual-required");

    const ordinary = await inspectGreenhouseForm(context.ledger, context.workspace, context.packetId, mockFormFetch(ordinaryForm(), []));
    const formPath = join(context.workspace.submissionFormsPath, `${ordinary.formSnapshotId}.json`);
    const tampered = JSON.parse(await readFile(formPath, "utf8")) as { schema: { questions: Array<{ label: string }> } };
    const firstQuestion = tampered.schema.questions[0];
    assert.ok(firstQuestion !== undefined);
    firstQuestion.label = "Disability status";
    await writeFile(formPath, `${JSON.stringify(tampered)}\n`, { mode: 0o600 });
    await assert.rejects(
      () => prepareGreenhouseManifest(context.ledger, context.workspace, ordinary.formSnapshotId, join(context.root, "not-read.json")),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_MANIFEST_INVALID",
    );
  });
});

test("Greenhouse ledger attempt reservations are immutable and one concurrent local target claim wins", async () => {
  await withSetup(async (context) => {
    const { manifestId } = await prepareOrdinaryManifest(context);
    const firstConsent = await withInteractiveTty(() => createGreenhouseConsent(
      context.ledger,
      context.workspace,
      manifestId,
      "10m",
      greenhouseConsentStatement(manifestId),
    ));
    const secondConsent = await withInteractiveTty(() => createGreenhouseConsent(
      context.ledger,
      context.workspace,
      manifestId,
      "10m",
      greenhouseConsentStatement(manifestId),
    ));
    const now = new Date("2025-01-01T00:00:00.000Z");
    const reservations = await Promise.allSettled([
      reserveGreenhouseDispatch(context.ledger, context.workspace, firstConsent.consentId, greenhouseSendStatement(firstConsent.consentId), now),
      reserveGreenhouseDispatch(context.ledger, context.workspace, secondConsent.consentId, greenhouseSendStatement(secondConsent.consentId), now),
    ]);
    const fulfilled = reservations.filter((result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof reserveGreenhouseDispatch>>> => result.status === "fulfilled");
    const rejected = reservations.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(rejected[0]?.reason instanceof CareerOpsError);
    assert.equal((rejected[0]?.reason as CareerOpsError).code, "GREENHOUSE_SUBMISSION_ALREADY_ATTEMPTED");
    const reserved = fulfilled[0]?.value;
    assert.ok(reserved !== undefined);

    context.ledger.createGreenhouseOutcome({
      id: "outcome_00000000-0000-0000-0000-000000000000",
      attemptId: reserved.attemptId,
      outcome: "submitted-unknown",
      createdAt: "2025-01-01T00:00:01.000Z",
    });
    assert.equal(context.ledger.getGreenhouseOutcome(reserved.attemptId)?.outcome, "submitted-unknown");
    assert.equal(greenhouseAttemptStatus(context.ledger, reserved.attemptId).state, "reconciliation-needed");
    assert.throws(
      () => context.ledger.createGreenhouseOutcome({
        id: "outcome_11111111-1111-1111-1111-111111111111",
        attemptId: reserved.attemptId,
        outcome: "server-accepted",
        receiptReference: "synthetic.candidate@example.test",
        createdAt: "2025-01-01T00:00:02.000Z",
      }),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_MANIFEST_INVALID",
    );
    const outcomeRows = JSON.stringify(context.ledger.db.prepare("SELECT * FROM greenhouse_outcomes").all());
    assert.doesNotMatch(outcomeRows, /synthetic\.candidate@example\.test/u);
    await assert.rejects(
      () => reserveGreenhouseDispatch(context.ledger, context.workspace, reserved.consentId, greenhouseSendStatement(reserved.consentId)),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_SUBMISSION_ALREADY_ATTEMPTED",
    );
    assert.throws(
      () => context.ledger.db.prepare("UPDATE greenhouse_outcomes SET outcome = ? WHERE id = ?").run("server-accepted", "outcome_00000000-0000-0000-0000-000000000000"),
      /immutable/u,
    );
  });
});

test("a corrected profile identity cannot reserve the same Greenhouse role twice in one workspace", async () => {
  await withSetup(async (context) => {
    const { manifestId } = await prepareOrdinaryManifest(context);
    const firstConsent = await withInteractiveTty(() => createGreenhouseConsent(
      context.ledger,
      context.workspace,
      manifestId,
      "10m",
      greenhouseConsentStatement(manifestId),
    ));
    const now = new Date("2025-01-01T00:00:00.000Z");
    await reserveGreenhouseDispatch(
      context.ledger,
      context.workspace,
      firstConsent.consentId,
      greenhouseSendStatement(firstConsent.consentId),
      now,
    );

    const editedProfile = structuredClone(context.ledger.getActiveProfile().profile);
    editedProfile.identity.city = "Corrected City";
    editedProfile.identity.email = "corrected.candidate@example.test";
    context.ledger.createProfileVersion(editedProfile, "/external/corrected-profile.synthetic.json");
    const secondPacket = await runApply(context.ledger, context.workspace, {
      kind: "greenhouse-snapshot",
      boardToken: "exampleboard",
      jobId: "42",
    });
    const inspected = await inspectGreenhouseForm(
      context.ledger,
      context.workspace,
      secondPacket.packet.packetId,
      mockFormFetch(ordinaryForm(), []),
    );
    const secondResume = join(context.root, "corrected-resume.pdf");
    const secondData = join(context.root, "corrected-application-data.json");
    await writeFile(secondResume, "%PDF-1.7\ncorrected synthetic resume\n", { mode: 0o600 });
    await writeFile(secondData, JSON.stringify({
      schemaVersion: 1,
      answers: {
        first_name: "Synthetic",
        last_name: "Candidate",
        email: "corrected.candidate@example.test",
      },
      attachments: { resume: secondResume },
    }), { mode: 0o600 });
    const secondManifest = await prepareGreenhouseManifest(context.ledger, context.workspace, inspected.formSnapshotId, secondData);
    const secondConsent = await withInteractiveTty(() => createGreenhouseConsent(
      context.ledger,
      context.workspace,
      secondManifest.manifestId,
      "10m",
      greenhouseConsentStatement(secondManifest.manifestId),
    ));
    await assert.rejects(
      () => reserveGreenhouseDispatch(
        context.ledger,
        context.workspace,
        secondConsent.consentId,
        greenhouseSendStatement(secondConsent.consentId),
        now,
      ),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_SUBMISSION_ALREADY_ATTEMPTED",
    );
  });
});

test("CLI contract requires explicit Greenhouse execution and keeps apply's local snapshot selector distinct", () => {
  const apply = parseCliArgs([
    "apply",
    "--greenhouse",
    "exampleboard",
    "--job-id",
    "42",
    "--workspace",
    "/tmp/careerops-external",
  ]);
  assert.equal(apply.kind, "apply");
  if (apply.kind === "apply") assert.equal(apply.selector.kind, "greenhouse-snapshot");
  const status = parseCliArgs([
    "greenhouse",
    "status",
    "--workspace",
    "/tmp/careerops-external",
    "--attempt",
    "attempt_00000000-0000-0000-0000-000000000000",
  ]);
  assert.equal(status.kind, "greenhouse-status");
  if (status.kind === "greenhouse-status") assert.equal(status.selector.kind, "attempt");
  assert.throws(
    () => parseCliArgs(["greenhouse", "send", "--workspace", "/tmp/careerops-external", "--consent", "consent_00000000-0000-0000-0000-000000000000", "--approval", "no"]),
    (error: unknown) => error instanceof CareerOpsError && error.code === "INVALID_ARGUMENT",
  );
  assert.throws(
    () => parseCliArgs(["apply", "--greenhouse", "exampleboard", "--workspace", "/tmp/careerops-external"]),
    (error: unknown) => error instanceof CareerOpsError && error.code === "INVALID_ARGUMENT",
  );
});
