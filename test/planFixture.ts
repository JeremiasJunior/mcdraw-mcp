const existingStep = (id: string, label: string, line: number) => ({
  id,
  label,
  folded: true,
  evidence: [`api/src/reserve.ts:${line}`],
});

const existingPiece = (id: string, label: string, parent: string, file: string) => ({
  id,
  label,
  kind: "component",
  parent,
  folded: true,
  evidence: [`web/src/${file}:1`],
});

const existingField = (id: string, label: string, type: string, line: number) => ({
  id,
  label,
  type,
  folded: true,
  evidence: [`api/db/schema.sql:${line}`],
});

const existingTable = (id: string, label: string, line: number, fields: unknown[]) => ({
  id,
  label,
  folded: true,
  evidence: [`api/db/schema.sql:${line}`],
  fields,
});

export const journeyView = {
  id: "journey",
  question: "What does a visitor go through to reach a call?",
  form: "journey",
  screens: [
    {
      id: "landing",
      label: "Landing page",
      folded: true,
      evidence: ["web/src/pages/index.tsx:1"],
    },
    {
      id: "pricing",
      label: "Pricing",
      folded: true,
      evidence: ["web/src/pages/pricing.tsx:1"],
    },
    {
      id: "signup",
      label: "Sign up",
      folded: true,
      evidence: ["web/src/pages/signup.tsx:1"],
    },
    { id: "booking", label: "Book a session", status: "proposed", action: "Next" },
    {
      id: "connecting",
      label: "Connecting",
      status: "proposed",
      failures: [
        {
          id: "camera-blocked",
          label: "Camera blocked",
          status: "proposed",
          action: "Try again",
          returnsTo: "connecting",
        },
      ],
    },
    {
      id: "call",
      label: "Call",
      status: "proposed",
      failures: [
        {
          id: "call-failed",
          label: "Connection failed",
          status: "proposed",
          action: "Try again",
          returnsTo: "connecting",
        },
      ],
    },
    {
      id: "finished",
      label: "Finished",
      status: "proposed",
      action: "Talk again",
      returnsTo: "call",
    },
  ],
};

export const pipelineView = {
  id: "server",
  question: "What does the server do with a public booking?",
  form: "pipeline",
  endpoints: [
    {
      id: "public-book",
      label: "Book without login",
      status: "proposed",
      method: "POST",
      path: "/v2/public/sessions",
      steps: [
        {
          id: "limit-ip",
          label: "Limit by IP",
          status: "proposed",
          failure: { code: "429", label: "Too many bookings" },
        },
        {
          id: "validate",
          label: "Validate the body",
          status: "proposed",
          failure: { code: "400", label: "Invalid uuid" },
        },
        {
          id: "read-key",
          label: "Read the key from the secret",
          status: "proposed",
          failure: { code: "503", label: "Key not set" },
        },
        {
          id: "reserve-step",
          label: "Reserve a session",
          status: "proposed",
          reuses: "reservation",
        },
        { id: "respond", label: "Answer session and nonce", status: "proposed" },
      ],
    },
    {
      id: "list-sessions",
      label: "List sessions",
      method: "GET",
      path: "/v2/sessions",
      folded: true,
      evidence: ["api/src/routes/sessions.ts:8"],
      steps: [existingStep("read-sessions", "Read the sessions", 40)],
    },
    {
      id: "show-session",
      label: "Show a session",
      method: "GET",
      path: "/v2/sessions/:id",
      folded: true,
      evidence: ["api/src/routes/sessions.ts:20"],
      steps: [existingStep("read-session", "Read the session", 52)],
    },
  ],
  flows: [
    {
      id: "reservation",
      label: "Reservation flow",
      evidence: ["api/src/reserve.ts:1"],
      steps: [
        existingStep("lock-user", "Lock the user", 4),
        existingStep("reuse-pending", "Reuse a pending booking", 9),
        existingStep("pick-agent", "Pick an agent", 14),
        existingStep("create-session", "Create the session", 19),
        existingStep("make-nonce", "Make the nonce", 24),
        existingStep("save-booking", "Save the booking", 28),
        existingStep("notify-vendor", "Tell the vendor", 31),
        existingStep("return-session", "Return the session", 35),
      ],
    },
  ],
};

export const treeView = {
  id: "page",
  question: "Which pieces does the booking page add?",
  form: "tree",
  pieces: [
    {
      id: "book-route",
      label: "/book",
      kind: "route",
      evidence: ["web/src/pages/book.tsx:1"],
    },
    existingPiece("page-layout", "Page layout", "book-route", "Layout.tsx"),
    existingPiece("site-header", "Site header", "book-route", "Header.tsx"),
    existingPiece("site-footer", "Site footer", "book-route", "Footer.tsx"),
    {
      id: "booking-form",
      label: "Booking form",
      kind: "component",
      parent: "book-route",
      status: "proposed",
    },
    {
      id: "use-booking",
      label: "useBooking",
      kind: "hook",
      parent: "booking-form",
      status: "proposed",
    },
    {
      id: "sessions-client",
      label: "Sessions client",
      kind: "client",
      parent: "use-booking",
      status: "changed",
      evidence: ["web/src/api/sessions.ts:10"],
    },
    {
      id: "call-frame",
      label: "Call iframe",
      kind: "component",
      parent: "book-route",
      status: "proposed",
    },
    {
      id: "call-url",
      label: "Call URL per environment",
      kind: "config",
      parent: "call-frame",
      status: "proposed",
    },
  ],
};

export const sequenceView = {
  id: "exchange",
  question: "Who sends what when a visitor books?",
  form: "sequence",
  participants: [
    { id: "browser", label: "Browser", evidence: ["web/src/pages/book.tsx:1"] },
    { id: "api", label: "Our server", evidence: ["api/src/app.ts:1"] },
    { id: "vendor", label: "Call vendor", evidence: ["https://vendor.example/docs"] },
  ],
  messages: [
    {
      id: "book",
      label: "Book a session",
      from: "browser",
      to: "api",
      status: "proposed",
      payload: "{ uuid }",
    },
    {
      id: "reserve",
      label: "Reserve with the key",
      from: "api",
      to: "vendor",
      evidence: ["api/src/reserve.ts:12"],
    },
    {
      id: "lock",
      label: "Lock the visitor",
      from: "api",
      to: "api",
      status: "changed",
      evidence: ["api/src/lock.ts:4"],
    },
    {
      id: "answer",
      label: "Session and nonce",
      from: "api",
      to: "browser",
      status: "proposed",
      payload: "{ sessionId, nonce }",
    },
  ],
};

export const referencePlan = {
  name: "public-session",
  title: "Public session booking",
  summary: "A public page books a session for a visitor and opens the call in an iframe.",
  views: [sequenceView, journeyView, pipelineView, treeView],
  decisions: [
    { id: "agents", text: "Do demo agents share the lesson pool?", blocks: ["reserve"] },
    { id: "limit", text: "Is 200 bookings an hour enough?", blocks: ["book", "lock"] },
    { id: "pool", text: "Do public sessions get their own agents?", blocks: ["pick-agent"] },
    { id: "camera", text: "Who grants the camera to the iframe?", blocks: ["connecting"] },
  ],
};

export const conceptView = {
  id: "owners",
  question: "Who owns each record of a public booking?",
  form: "concept",
  areas: [
    { id: "visitor-area", label: "Visitor" },
    { id: "server-area", label: "Our server" },
  ],
  nodes: [
    { id: "visitor-uuid", label: "Visitor uuid", status: "proposed", area: "visitor-area" },
    { id: "booking-record", label: "Public booking", status: "proposed", area: "server-area" },
    {
      id: "session-record",
      label: "Session",
      area: "server-area",
      evidence: ["api/src/models/session.ts:1"],
    },
    { id: "agent-record", label: "Agent", area: "server-area", evidence: ["api/src/models/agent.ts:1"] },
  ],
  links: [
    { id: "keeps-uuid", label: "keeps", from: "booking-record", to: "visitor-uuid", status: "proposed" },
    { id: "opens-session", label: "opens", from: "booking-record", to: "session-record", status: "proposed" },
    { id: "runs-session", label: "runs", from: "agent-record", to: "session-record", evidence: ["api/src/models/session.ts:9"] },
  ],
};

export const entitiesView = {
  id: "storage",
  question: "Where does a public booking get stored?",
  form: "entities",
  tables: [
    {
      id: "sessions-table",
      label: "sessions",
      evidence: ["api/db/schema.sql:20"],
      fields: [
        existingField("sessions-id", "id", "bigint", 21),
        existingField("sessions-user", "user_id", "bigint", 22),
        existingField("sessions-agent", "agent_id", "bigint", 23),
        {
          id: "sessions-visitor",
          label: "visitor_uuid",
          type: "varchar(36)",
          status: "proposed",
        },
        { id: "sessions-public", label: "is_public", type: "tinyint(1)", status: "proposed" },
      ],
    },
    {
      id: "bookings-table",
      label: "public_bookings",
      status: "proposed",
      fields: [
        { id: "bookings-id", label: "id", type: "bigint", status: "proposed" },
        { id: "bookings-ip", label: "ip", type: "varchar(45)", status: "proposed" },
        { id: "bookings-session", label: "session_id", type: "bigint", status: "proposed" },
        { id: "bookings-created", label: "created_at", type: "datetime", status: "proposed" },
      ],
    },
    existingTable("users-table", "users", 1, [
      existingField("users-id", "id", "bigint", 2),
      existingField("users-email", "email", "varchar(255)", 3),
    ]),
    existingTable("agents-table", "agents", 10, [
      existingField("agents-id", "id", "bigint", 11),
      existingField("agents-pool", "pool", "varchar(32)", 12),
    ]),
    existingTable("lessons-table", "lessons", 30, [
      existingField("lessons-id", "id", "bigint", 31),
    ]),
  ],
  relations: [
    {
      id: "booking-session",
      label: "books",
      from: "bookings-table",
      to: "sessions-table",
      status: "proposed",
    },
    {
      id: "session-user",
      label: "belongs to",
      from: "sessions-table",
      to: "users-table",
      evidence: ["api/db/schema.sql:22"],
    },
    {
      id: "session-agent",
      label: "is run by",
      from: "sessions-table",
      to: "agents-table",
      evidence: ["api/db/schema.sql:23"],
    },
    {
      id: "lesson-agent",
      label: "is taught by",
      from: "lessons-table",
      to: "agents-table",
      evidence: ["api/db/schema.sql:32"],
    },
  ],
};

export const storagePlan = {
  name: "booking-storage",
  title: "Booking storage",
  views: [conceptView, entitiesView],
  decisions: [],
};

export const topicPlan = {
  ...storagePlan,
  name: "booking-topics",
  views: [
    ...storagePlan.views,
    journeyView,
    pipelineView,
    sequenceView,
    {
      id: "cancel",
      form: "sequence",
      question: "How is a session cancelled?",
      participants: [
        { id: "visitor-cancel", label: "Visitor", status: "proposed" },
        { id: "api-cancel", label: "Booking service", status: "proposed" },
      ],
      messages: [
        {
          id: "request-cancel",
          label: "Cancel a booking",
          from: "visitor-cancel",
          to: "api-cancel",
          status: "proposed",
        },
      ],
    },
  ],
  tabs: [
    { id: "features", label: "Funcionalidades", views: [{ id: "owners" }] },
    { id: "screens", label: "Telas", views: [{ id: "journey" }] },
    { id: "backend", label: "Backend", views: [{ id: "server" }] },
    { id: "data", label: "Modelo de dados", views: [{ id: "storage" }] },
    {
      id: "flows",
      label: "Sequências",
      views: [
        { id: "exchange", label: "Agendamento" },
        { id: "cancel", label: "Cancelamento" },
      ],
    },
  ],
  decisions: [{ id: "policy", text: "Can a visitor cancel?", blocks: ["request-cancel", "book"] }],
};
