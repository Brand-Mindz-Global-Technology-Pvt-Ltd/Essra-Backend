import nodemailer from "nodemailer";
import { lookup } from "node:dns/promises";
import { ApiError } from "./http.js";

export function createSignupMailer(
  config,
  { transportFactory, logger = console } = {},
) {
  const configured = Boolean(
    config.SMTP_HOST &&
    config.SMTP_USER &&
    config.SMTP_PASSWORD &&
    config.SMTP_FROM &&
    config.OTP_SECRET,
  );
  async function transportForRequest() {
    if (transportFactory) return transportFactory();
    // Use the OS resolver, including its configured network DNS, while verifying
    // the original SMTP hostname in TLS. No pinned IP or disabled certificate checks.
    const { address } = await lookup(config.SMTP_HOST, { family: 4 });
    return nodemailer.createTransport({
      host: address,
      servername: config.SMTP_HOST,
      port: config.SMTP_PORT,
      secure: config.SMTP_PORT === 465,
      requireTLS: true,
      auth: { user: config.SMTP_USER, pass: config.SMTP_PASSWORD },
      tls: {
        servername: config.SMTP_HOST,
        rejectUnauthorized: true,
        minVersion: "TLSv1.2",
      },
      connectionTimeout: 5000,
      greetingTimeout: 5000,
      socketTimeout: 8000,
      disableFileAccess: true,
      disableUrlAccess: true,
      logger: false,
      debug: false,
    });
  }
  return {
    configured,
    contactConfigured: Boolean(
      config.SMTP_HOST &&
      config.SMTP_USER &&
      config.SMTP_PASSWORD &&
      config.SMTP_FROM,
    ),
    async sendContactMessage(input, attachment) {
      let transport;
      try {
        transport = await transportForRequest();
        const result = await transport.sendMail({
          from: { name: "ESSRA Website Enquiries", address: config.SMTP_FROM },
          to: { address: config.CONTACT_TO || config.SMTP_FROM },
          replyTo: { name: input.name, address: input.email },
          subject: `ESSRA enquiry ${input.enquiryNumber}: ${input.subject}`,
          text: [
            `Name: ${input.name}`,
            `Email: ${input.email}`,
            `Phone: ${input.phone}`,
            `Order ID: ${input.orderId || "Not provided"}`,
            `Subject: ${input.subject}`,
            `Enquiry ID: ${input.enquiryNumber}`,
            "",
            input.message,
          ].join("\n"),
          attachments: attachment ? [attachment] : [],
          disableFileAccess: true,
          disableUrlAccess: true,
        });
        if (!result.accepted?.length || result.rejected?.length)
          throw new Error("CONTACT_DELIVERY_REJECTED");
      } catch {
        logger.error(JSON.stringify({ event: "contact_email_failed" }));
        throw new ApiError(
          503,
          "CONTACT_EMAIL_UNAVAILABLE",
          "Your message could not be sent. Please try again later.",
        );
      } finally {
        transport?.close();
      }
    },
    async sendEnquiryAcknowledgement(input) {
      let transport;
      try {
        transport = await transportForRequest();
        const result = await transport.sendMail({
          from: { name: "ESSRA Support", address: config.SMTP_FROM },
          to: { address: input.email },
          subject: `We received your ESSRA enquiry ${input.enquiryNumber}`,
          headers: { "Auto-Submitted": "auto-generated", "X-Auto-Response-Suppress": "All" },
          text: `Hi ${input.name},\n\nWe received your enquiry and our team will review it.\n\nEnquiry ID: ${input.enquiryNumber}\nCategory: ${input.category}\nSubject: ${input.subject}\nStatus: New\n\nPlease keep your Enquiry ID for future updates.\n\nESSRA Support`,
        });
        if (!result.accepted?.length || result.rejected?.length) throw new Error("ENQUIRY_ACK_REJECTED");
      } catch {
        logger.error(JSON.stringify({ event: "enquiry_acknowledgement_failed" }));
        throw new ApiError(503, "ENQUIRY_EMAIL_UNAVAILABLE", "The enquiry acknowledgement could not be sent.");
      } finally { transport?.close(); }
    },
    async sendEnquiryStatusUpdate(input) {
      let transport;
      try {
        transport = await transportForRequest();
        const result = await transport.sendMail({
          from: { name: "ESSRA Support", address: config.SMTP_FROM },
          to: { address: input.email },
          subject: `Update on ESSRA enquiry ${input.enquiryNumber}`,
          headers: { "Auto-Submitted": "auto-generated", "X-Auto-Response-Suppress": "All" },
          text: `Hi ${input.name},\n\nThe status of your ESSRA enquiry has been updated.\n\nEnquiry ID: ${input.enquiryNumber}\nStatus: ${input.status}\n${input.action ? `Resolution: ${input.action}\n` : ""}\nOur team will contact you if we need more information.\n\nESSRA Support`,
        });
        if (!result.accepted?.length || result.rejected?.length) throw new Error("ENQUIRY_STATUS_REJECTED");
      } catch {
        logger.error(JSON.stringify({ event: "enquiry_status_email_failed" }));
        throw new ApiError(503, "ENQUIRY_EMAIL_UNAVAILABLE", "The enquiry status update could not be sent.");
      } finally { transport?.close(); }
    },
    async verify() {
      if (!configured)
        throw new ApiError(
          503,
          "EMAIL_NOT_CONFIGURED",
          "Email delivery is not configured.",
        );
      const transport = await transportForRequest();
      try {
        return await transport.verify();
      } finally {
        transport.close();
      }
    },
    async sendSignupCode(email, code, { purpose = "signup", expiresAt } = {}) {
      const admin = purpose === "admin-login";
      const googleLink = purpose === "google-link";
      const destination = admin
        ? "ESSRA admin sign-in page"
        : googleLink ? "ESSRA Google account verification page" : "ESSRA signup page";
      const action = admin ? "admin sign-in" : googleLink ? "Google account linking" : "ESSRA account";
      // Absolute server expiry stays accurate after delivery delays and resends.
      const expiry = expiresAt == null ? null : new Date(expiresAt);
      const expiryTime = expiry && Number.isFinite(expiry.getTime())
        ? `${expiry.toISOString().slice(0, 19).replace('T', ' ')} UTC`
        : null;
      const linkExpiry = expiryTime
        ? `This code expires at ${expiryTime}.`
        : 'This code uses the original verification expiry.';
      const linkExpiryMessage = `${linkExpiry} Resending does not extend the original expiry. If that time has passed, choose Google sign-in again to request a new verification.`;

      if (!configured)
        throw new ApiError(
          503,
          "EMAIL_NOT_CONFIGURED",
          "Email verification is temporarily unavailable. Please try again later.",
        );
      for (let attempt = 0; attempt < 2; attempt++) {
        let transport;
        try {
          transport = await transportForRequest();
          const result = await transport.sendMail({
            from: {
              name: admin
                ? "ESSRA Admin Sign-in"
                : "ESSRA Account Verification",
              address: config.SMTP_FROM,
            },
            to: { address: email },
            subject: admin
              ? `${code} is your ESSRA admin sign-in code`
              : `${code} is your ESSRA verification code`,
            headers: {
              "Auto-Submitted": "auto-generated",
              "X-Auto-Response-Suppress": "All",
            },
            text: `Your ESSRA verification code is ${code}.\n\nEnter this six-digit code on the ${destination}. ${googleLink ? linkExpiryMessage : "It expires in 10 minutes."} Do not share it with anyone.\n\nIf you did not request ${action}, ignore this email.`,
            html: `<!doctype html><html><body style="margin:0;background:#fbfbf9;font-family:Arial,sans-serif;color:#202020"><div style="max-width:480px;margin:32px auto;padding:32px;background:white;border:1px solid #e8dec8;border-radius:16px"><p style="color:#bf0013;font-size:22px;font-weight:700">ESSRA</p><h1 style="font-size:24px">Verify your email</h1><p>Enter this six-digit code on the ${destination}:</p><p style="padding:20px;background:#fbf9f2;border-radius:8px;color:#8c1116;font-size:36px;font-weight:700;letter-spacing:8px;text-align:center">${code}</p><p>${googleLink ? linkExpiryMessage : "This code expires in <strong>10 minutes</strong>."} Only the latest code works.</p><p style="font-size:13px;color:#68635f">Never share this code. If you did not request ${action}, ignore this email.</p></div></body></html>`,
          });
          if (!result.accepted?.length || result.rejected?.length)
            throw Object.assign(new Error("Email rejected"), {
              code: "EMAIL_REJECTED",
            });
          logger.info(
            JSON.stringify({
              event: admin
                ? "admin_login_email_accepted"
                : "signup_email_accepted",
              messageId: result.messageId || null,
              accepted: result.accepted.length,
            }),
          );
          return { messageId: result.messageId || null };
        } catch (error) {
          const transient =
            ["ETIMEDOUT", "ECONNECTION", "ESOCKET", "EDNS"].includes(
              error.code,
            ) || [421, 450, 451, 452].includes(error.responseCode);
          logger.error(
            JSON.stringify({
              event: admin ? "admin_login_email_failed" : "signup_email_failed",
              code: error.code || "SMTP_ERROR",
              smtpStatus: Number.isInteger(error.responseCode)
                ? error.responseCode
                : null,
              retrying: attempt === 0 && transient,
            }),
          );
          if (attempt === 0 && transient) continue;
          throw new ApiError(
            503,
            "EMAIL_UNAVAILABLE",
            "We could not send your verification email. Please try again later.",
          );
        } finally {
          transport?.close();
        }
      }
    },
  };
}
