function formatIcsDate(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function escapeIcs(text = "") {
  return String(text)
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\n/g, "\\n");
}

function generateIcsInvite(session, mentor) {
  const start = new Date(session.slot);
  const validStart = isNaN(start.getTime()) ? new Date() : start;
  const end = new Date(validStart.getTime() + Number(session.duration || 15) * 60 * 1000);
  const now = new Date();

  const summary = `1:1 Mentorship: ${mentor.name} & ${session.studentName}`;
  const description = [
    `Google Meet Link: ${session.meetLink}`,
    `Duration: ${session.duration} min`,
    `Mentor: ${mentor.name} (${mentor.college || ""})`,
    `Student: ${session.studentName}`,
    "",
    "Policy: Free reschedule or 100% refund up to 6 hours before start. Full refund if mentor does not join within 10 mins.",
  ].join("\n");

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//FinaleBeacon//Mentor Booking//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:REQUEST",
    "BEGIN:VEVENT",
    `UID:session-${session._id}@finalebeacon.com`,
    `DTSTAMP:${formatIcsDate(now)}`,
    `DTSTART:${formatIcsDate(validStart)}`,
    `DTEND:${formatIcsDate(end)}`,
    `SUMMARY:${escapeIcs(summary)}`,
    `DESCRIPTION:${escapeIcs(description)}`,
    `LOCATION:${escapeIcs(session.meetLink || "Google Meet")}`,
    `URL:${escapeIcs(session.meetLink || "")}`,
    "STATUS:CONFIRMED",
  ];

  if (session.studentEmail) {
    lines.push(`ATTENDEE;CN=${escapeIcs(session.studentName)};RSVP=TRUE:mailto:${session.studentEmail}`);
  }
  if (mentor.email) {
    lines.push(`ATTENDEE;CN=${escapeIcs(mentor.name)};RSVP=TRUE:mailto:${mentor.email}`);
  }

  lines.push(
    "BEGIN:VALARM",
    "TRIGGER:-PT60M",
    "ACTION:DISPLAY",
    `DESCRIPTION:Reminder: 1:1 session starts in 1 hour (${session.meetLink})`,
    "END:VALARM",
    "BEGIN:VALARM",
    "TRIGGER:-PT10M",
    "ACTION:DISPLAY",
    `DESCRIPTION:Starting in 10 minutes! Join Google Meet: ${session.meetLink}`,
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR"
  );

  return lines.join("\r\n");
}

function buildGoogleCalendarUrl(session, mentor) {
  const start = new Date(session.slot);
  if (isNaN(start.getTime())) return "";
  const end = new Date(start.getTime() + Number(session.duration || 15) * 60 * 1000);
  const qs = new URLSearchParams({
    action: "TEMPLATE",
    text: `1:1 Mentorship: ${mentor.name} × ${session.studentName}`,
    dates: `${formatIcsDate(start)}/${formatIcsDate(end)}`,
    details: `Join Google Meet: ${session.meetLink}\n\nDuration: ${session.duration} min\nMentor: ${mentor.name} (${mentor.college || ""})`,
    location: session.meetLink || "Google Meet",
  });
  return `https://calendar.google.com/calendar/render?${qs.toString()}`;
}

async function sendViaResend({ to, subject, html, icsContent }) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return { sent: false, provider: "none", error: "RESEND_API_KEY not configured" };

  const from = process.env.EMAIL_FROM || "FinaleBeacon Mentors <onboarding@resend.dev>";
  const body = {
    from,
    to: Array.isArray(to) ? to : [to],
    subject,
    html,
  };
  if (icsContent) {
    body.attachments = [
      {
        filename: "mentorship-session.ics",
        content: Buffer.from(icsContent).toString("base64"),
      },
    ];
  }

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errText = await res.text();
    return { sent: false, provider: "resend", error: errText };
  }
  return { sent: true, provider: "resend", error: "" };
}

function renderConfirmationHtml({ recipientName, role, session, mentor, slotText, gcalUrl }) {
  return `
  <div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;background:#f8fafc;border-radius:16px;">
    <div style="background:#ffffff;padding:28px;border-radius:16px;border:1px solid #e2e8f0;">
      <p style="font-size:11px;font-weight:800;letter-spacing:2px;color:#2667ff;text-transform:uppercase;margin:0 0 8px;">1:1 Mentorship Confirmed</p>
      <h2 style="margin:0 0 12px;color:#0f172a;">Hi ${recipientName || "there"}, your session is booked!</h2>
      <p style="color:#475569;font-size:14px;line-height:1.6;">
        ${role === "mentor"
          ? `A student (${session.studentName}) has booked a ${session.duration}-minute mentorship session with you.`
          : `Your ${session.duration}-minute 1:1 session with <strong>${mentor.name}</strong> (${mentor.college || ""}) is confirmed.`}
      </p>
      <div style="background:#f1f5f9;border-radius:12px;padding:16px;margin:20px 0;font-size:13px;color:#334155;">
        <p style="margin:4px 0;"><strong>Date & Time:</strong> ${slotText}</p>
        <p style="margin:4px 0;"><strong>Duration:</strong> ${session.duration} mins · ₹${session.price}</p>
        <p style="margin:4px 0;"><strong>Student:</strong> ${session.studentName} (${session.studentEmail}${session.studentPhone ? ` · ${session.studentPhone}` : ""})</p>
        <p style="margin:4px 0;"><strong>Google Meet:</strong> <a href="${session.meetLink}" style="color:#2667ff;">${session.meetLink}</a></p>
      </div>
      <div style="margin:20px 0;">
        <a href="${session.meetLink}" style="display:inline-block;background:#2667ff;color:#ffffff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:700;font-size:14px;">Join Google Meet</a>
        ${gcalUrl ? `<a href="${gcalUrl}" style="display:inline-block;margin-left:10px;background:#0f172a;color:#ffffff;padding:12px 18px;border-radius:10px;text-decoration:none;font-weight:700;font-size:13px;">Add to Google Calendar</a>` : ""}
      </div>
      <p style="color:#64748b;font-size:12px;line-height:1.5;border-top:1px solid #e2e8f0;padding-top:14px;margin-top:20px;">
        <strong>Cancellation & No-Show Policy:</strong> Free reschedule or 100% refund up to 6 hours before session start. If a mentor does not join within 10 minutes, you receive an automatic full refund or free reschedule.
      </p>
    </div>
  </div>`;
}

async function sendBookingEmails(session, mentor, icsContent) {
  const slotDate = new Date(session.slot);
  const slotText = isNaN(slotDate.getTime())
    ? session.slot
    : slotDate.toLocaleString("en-IN", { dateStyle: "full", timeStyle: "short", timeZone: "Asia/Kolkata" }) + " IST";
  const gcalUrl = buildGoogleCalendarUrl(session, mentor);

  const result = {
    studentSent: false,
    mentorSent: false,
    provider: process.env.RESEND_API_KEY ? "resend" : "none",
    lastError: "",
  };

  if (!process.env.RESEND_API_KEY) {
    return result;
  }

  try {
    if (session.studentEmail) {
      const r = await sendViaResend({
        to: session.studentEmail,
        subject: `Session Confirmed: ${mentor.name} on ${slotText}`,
        html: renderConfirmationHtml({
          recipientName: session.studentName,
          role: "student",
          session,
          mentor,
          slotText,
          gcalUrl,
        }),
        icsContent,
      });
      result.studentSent = r.sent;
      if (r.error) result.lastError = r.error;
    }

    if (mentor.email) {
      const r = await sendViaResend({
        to: mentor.email,
        subject: `New 1:1 Booking: ${session.studentName} on ${slotText}`,
        html: renderConfirmationHtml({
          recipientName: mentor.name,
          role: "mentor",
          session,
          mentor,
          slotText,
          gcalUrl,
        }),
        icsContent,
      });
      result.mentorSent = r.sent;
      if (r.error) result.lastError = r.error;
    }
  } catch (err) {
    result.lastError = err.message;
  }

  return result;
}

async function sendReminderEmails(session, mentor, windowLabel = "soon") {
  if (!process.env.RESEND_API_KEY) {
    return { sent: false, provider: "none", error: "RESEND_API_KEY not configured" };
  }

  const slotDate = new Date(session.slot);
  const slotText = isNaN(slotDate.getTime())
    ? session.slot
    : slotDate.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" }) + " IST";

  const recipients = [session.studentEmail, mentor?.email].filter(Boolean);
  if (recipients.length === 0) return { sent: false, provider: "resend", error: "No recipients" };

  const html = `
  <div style="font-family:Inter,Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;background:#f8fafc;">
    <div style="background:#ffffff;padding:24px;border-radius:16px;border:1px solid #e2e8f0;">
      <p style="font-size:11px;font-weight:800;letter-spacing:2px;color:#2667ff;text-transform:uppercase;margin:0 0 8px;">Session Reminder (${windowLabel})</p>
      <h2 style="margin:0 0 10px;color:#0f172a;">Your 1:1 Mentorship starts ${windowLabel}!</h2>
      <p style="color:#475569;font-size:14px;">${mentor?.name || session.mentorName} × ${session.studentName} · ${slotText}</p>
      <div style="margin:18px 0;">
        <a href="${session.meetLink}" style="display:inline-block;background:#2667ff;color:#ffffff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:700;font-size:14px;">Join Google Meet Now</a>
      </div>
      <p style="color:#64748b;font-size:12px;">Direct link: ${session.meetLink}</p>
    </div>
  </div>`;

  return sendViaResend({
    to: recipients,
    subject: `Reminder: Your mentorship session starts ${windowLabel}`,
    html,
  });
}

module.exports = {
  generateIcsInvite,
  buildGoogleCalendarUrl,
  sendBookingEmails,
  sendReminderEmails,
};
