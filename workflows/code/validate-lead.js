// Source of the "Validate & normalize" Code node. scripts/build-workflows.mjs copies this
// function into workflows/lead-intake.json; test/validate-lead.test.js tests it directly.
// Keep it dependency-free: it runs inside n8n's Code node sandbox.

export function validateLead(body) {
  const errors = [];
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  if (input !== body) errors.push({ field: 'body', message: 'expected a JSON object' });

  const text = (value, max) => {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    // Strip control characters (keeps line breaks in messages) and collapse spaces.
    const cleaned = String(value)
      .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '')
      .replace(/[ \t]+/g, ' ')
      .trim();
    if (!cleaned) return null;
    return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
  };

  // Honeypot: a hidden form field people never fill in, bots usually do.
  if (text(input.website, 200)) {
    errors.push({ field: 'website', message: 'spam check failed' });
  }

  const email = text(input.email, 254)?.toLowerCase() ?? null;
  if (!email) {
    errors.push({ field: 'email', message: 'required' });
  } else if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email) || email.includes('..')) {
    errors.push({ field: 'email', message: 'not a valid email address' });
  }

  const name =
    text(input.name, 120) ?? text([input.firstName, input.lastName].filter(Boolean).join(' '), 120);
  if (!name) errors.push({ field: 'name', message: 'required' });

  let phone = text(input.phone, 40);
  if (phone) {
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) {
      errors.push({ field: 'phone', message: 'expected 7 to 15 digits' });
    } else {
      phone = (phone.trim().startsWith('+') ? '+' : '') + digits;
    }
  }

  // Accepts 12000, "12000", "$12,000", "12k", "1.5m".
  let budget = null;
  if (input.budget !== undefined && input.budget !== null && input.budget !== '') {
    const raw = String(input.budget)
      .trim()
      .toLowerCase()
      .replace(/[$,\s]/g, '');
    const match = /^(\d+(?:\.\d+)?)([km])?$/.exec(raw);
    if (!match) {
      errors.push({ field: 'budget', message: 'expected a number' });
    } else {
      const multiplier = match[2] === 'k' ? 1_000 : match[2] === 'm' ? 1_000_000 : 1;
      budget = Math.round(Number(match[1]) * multiplier);
      if (budget > 100_000_000) errors.push({ field: 'budget', message: 'too large' });
    }
  }

  const lead = {
    email,
    name,
    company: text(input.company, 160),
    phone,
    budget,
    source: text(input.source, 60)?.toLowerCase() ?? 'website',
    message: text(input.message, 2000),
  };

  return { valid: errors.length === 0, errors, lead };
}
