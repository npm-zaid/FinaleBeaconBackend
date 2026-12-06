const crypto = require("crypto");

function base64Url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function generateFallbackMeetLink(mentorId, slot) {
  const seed = `${mentorId}-${slot}-${Date.now()}`;
  const digest = crypto.createHash("sha256").update(seed).digest("hex");
  const letters = digest
    .split("")
    .map((ch) => String.fromCharCode(97 + (parseInt(ch, 16) % 26)))
    .join("");
  return `https://meet.google.com/${letters.slice(0, 3)}-${letters.slice(3, 7)}-${letters.slice(7, 10)}`;
}

async function getOAuthAccessToken() {
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN } = process.env;
  if (GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET && GOOGLE_REFRESH_TOKEN) {
    const body = new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      refresh_token: GOOGLE_REFRESH_TOKEN,
      grant_type: "refresh_token",
    });
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    const data = await res.json();
    if (!res.ok || !data.access_token) {
      throw new Error(data.error_description || data.error || "Google OAuth token exchange failed");
    }
    return data.access_token;
  }

  const { GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_PRIVATE_KEY, GOOGLE_IMPERSONATE_EMAIL } = process.env;
  if (GOOGLE_SERVICE_ACCOUNT_EMAIL && GOOGLE_PRIVATE_KEY) {
    const now = Math.floor(Date.now() / 1000);
    const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = {
      iss: GOOGLE_SERVICE_ACCOUNT_EMAIL,
      scope: "https://www.googleapis.com/auth/calendar.events",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    };
    if (GOOGLE_IMPERSONATE_EMAIL) claims.sub = GOOGLE_IMPERSONATE_EMAIL;

    const payload = base64Url(JSON.stringify(claims));
    const signingInput = `${header}.${payload}`;
    const privateKey = GOOGLE_PRIVATE_KEY.replace(/\\n/g, "\n");
    const signature = crypto
      .createSign("RSA-SHA256")
      .update(signingInput)
      .sign(privateKey, "base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");

    const assertion = `${signingInput}.${signature}`;
    const body = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    });
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    const data = await res.json();
    if (!res.ok || !data.access_token) {
      throw new Error(data.error_description || data.error || "Google Service Account auth failed");
    }
    return data.access_token;
  }

  return null;
}

/**
 * Creates a Google Calendar event with a real Google Meet conference link if credentials
 * are configured, otherwise uses mentor.defaultMeetLink or generates a fallback Meet URL.
 */
async function createMeetForSession(session, mentor) {
  try {
    const accessToken = await getOAuthAccessToken();
    if (accessToken) {
      const startDate = new Date(session.slot);
      const endDate = new Date(startDate.getTime() + Number(session.duration) * 60 * 1000);
      const calendarId = encodeURIComponent(process.env.GOOGLE_CALENDAR_ID || "primary");

      const attendees = [{ email: session.studentEmail, displayName: session.studentName }];
      if (mentor.email) {
        attendees.push({ email: mentor.email, displayName: mentor.name });
      }

      const eventPayload = {
        summary: `1:1 Mentorship: ${mentor.name} × ${session.studentName}`,
        description: [
          `Duration: ${session.duration} minutes`,
          `Mentor: ${mentor.name} (${mentor.college || ""})`,
          `Student: ${session.studentName} (${session.studentEmail})`,
          "",
          "Cancellation & No-Show Policy: Free reschedule or 100% refund up to 6 hours before session start.",
        ].join("\n"),
        start: { dateTime: startDate.toISOString(), timeZone: "Asia/Kolkata" },
        end: { dateTime: endDate.toISOString(), timeZone: "Asia/Kolkata" },
        attendees,
        conferenceData: {
          createRequest: {
            requestId: `sess-${session._id}-${Date.now()}`,
            conferenceSolutionKey: { type: "hangoutsMeet" },
          },
        },
        reminders: {
          useDefault: false,
          overrides: [
            { method: "email", minutes: 60 },
            { method: "popup", minutes: 10 },
          ],
        },
      };

      const res = await fetch(
        `https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events?conferenceDataVersion=1&sendUpdates=all`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(eventPayload),
        }
      );
      const data = await res.json();
      const meetUri =
        data.hangoutLink ||
        data.conferenceData?.entryPoints?.find((e) => e.entryPointType === "video")?.uri;

      if (res.ok && meetUri) {
        return {
          meetLink: meetUri,
          meetSource: "google_calendar",
          calendarEventId: data.id || "",
        };
      }
      console.warn("[googleMeet] Calendar API fallback:", data.error?.message || res.status);
    }
  } catch (err) {
    console.warn("[googleMeet] Error creating Google Calendar event:", err.message);
  }

  if (mentor.defaultMeetLink && mentor.defaultMeetLink.startsWith("http")) {
    return {
      meetLink: mentor.defaultMeetLink.trim(),
      meetSource: "mentor_default",
      calendarEventId: "",
    };
  }

  return {
    meetLink: generateFallbackMeetLink(mentor._id || session.mentor, session.slot),
    meetSource: "generated",
    calendarEventId: "",
  };
}

module.exports = {
  createMeetForSession,
  generateFallbackMeetLink,
};
