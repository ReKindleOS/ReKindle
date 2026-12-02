/*
 * Link detection for social apps (URL ban).
 * ---------------------------------------------------------------------------
 * KindleChat, Neighbourhood and Topics reject posts that contain a link. A
 * plain "word.tld" regex is not enough: the KindleHub owner advertises new
 * competing sites with the dots replaced, because a domain written with
 * commas or spaces is not clickable but is still perfectly readable. Seen in
 * the wild (2026-10-26):
 *
 *     "nexora-chat-v12,netlify,app/ NEW WEBSITE v12"
 *     "nexora-chat-v12 netlify app"
 *     "nexora-chat-v12[.]netlify[.]app"
 *     "nexora-chat-v12 dot netlify dot app"
 *
 * The text is normalised first (full-width characters, unicode dots,
 * zero-width characters, "[.]", "(dot)", uppercase DOT), then runs of
 * hostname labels separated by dot-like separators are walked. A run is a
 * link when its last label is a TLD and the run looks like a hostname rather
 * than a sentence: comma/space-split runs need a host signal (a label with a
 * digit or hyphen, "www", a known hosting suffix such as netlify.app, or a
 * trailing slash), so ordinary chat ("hello, me and you", "I love this
 * online", "this is a great app") is not rejected. Plain dotted domains,
 * protocols (including hxxp) and IPs keep the original checks.
 *
 * The moderation worker mirrors this (containsUrl in
 * workers/rekindle-moderate/worker.js) - KEEP THEM IN SYNC.
 * scripts/test-link-guard.js runs one corpus through both implementations.
 */
(function () {
    'use strict';

    // Identical to the original domain regex so the dotted-domain behaviour
    // does not change; the chain checks reuse the same TLD set.
    var TLD_SRC = 'com|net|org|io|co|ai|app|dev|edu|gov|mil|int|biz|info|name|pro|museum|aero|coop|jobs|mobi|travel|arpa|asia|cat|tel|xxx|post|geo|mail|onion|bit|crypto|eth|us|uk|au|ca|de|fr|jp|cn|kr|ru|br|mx|es|it|nl|se|no|fi|dk|pl|cz|at|ch|be|pt|ie|nz|za|in|sg|hk|tw|id|th|vn|ph|my|xyz|club|online|site|top|ink|cc|tv|ws|me|nu|gg|to|vc|link|ly|sh';

    // The label/gap/TLD are captured so a sentence period followed by an
    // ordinary word cannot be mistaken for a domain. See dottedDomainIsLink().
    var DOTTED_RE = new RegExp('\\b([a-z0-9-]+)(\\s*)\\.(\\s*)(' + TLD_SRC + ')\\b', 'g');
    var TLD_RE = new RegExp('^(?:' + TLD_SRC + ')$');
    var IP_RE = /\b(\d{1,3})\s*\.\s*(\d{1,3})\s*\.\s*(\d{1,3})\s*\.\s*(\d{1,3})\b/g;
    var PROTOCOL_RE = /\bh\s*[xt]\s*[xt]\s*p\s*s?\s*[:/]{1,4}/;

    // TLDs that are also ordinary English words. A comma/space-split run that
    // ends in one of these needs an extra host signal before it counts as a
    // link ("hello, me" / "yes, to me" are conversations, not domains).
    var WORD_TLDS = {
        me: 1, to: 1, it: 1, in: 1, at: 1, us: 1, my: 1, be: 1,
        no: 1, is: 1, id: 1, do: 1, so: 1, am: 1, an: 1, as: 1,
        on: 1, or: 1, link: 1, online: 1, site: 1, top: 1, club: 1,
        info: 1, name: 1, pro: 1, ink: 1, mail: 1, travel: 1, jobs: 1,
        post: 1, cat: 1, bit: 1, tv: 1
    };

    // TLDs that are safe to accept from an obfuscated (comma/bracket/quote)
    // run. The word-like TLDs above are deliberately absent: "1st, it",
    // "\"Announcements\" app" and "15, to" are prose, not links. Real domains
    // written with those endings are caught by the dotted check or a hosting
    // suffix.
    var STRONG_TLDS = {
        com: 1, net: 1, org: 1, io: 1, co: 1, edu: 1, gov: 1, mil: 1, int: 1,
        biz: 1, xyz: 1, cc: 1, ws: 1, nu: 1, gg: 1, vc: 1, ly: 1,
        uk: 1, au: 1, ca: 1, de: 1, fr: 1, jp: 1, cn: 1, kr: 1, ru: 1, br: 1,
        mx: 1, es: 1, nl: 1, se: 1, fi: 1, dk: 1, pl: 1, cz: 1, ch: 1,
        pt: 1, ie: 1, nz: 1, za: 1, sg: 1, hk: 1, tw: 1, th: 1, vn: 1,
        ph: 1, crypto: 1, eth: 1
    };

    // Hosting platforms used for throwaway competing sites. A pair of labels
    // matching one of these is a host even when every separator is a space
    // ("netlify app", "discord gg").
    var HOST_SUFFIXES = {
        'netlify.app': 1, 'netlify.com': 1, 'vercel.app': 1, 'now.sh': 1,
        'github.io': 1, 'githubusercontent.com': 1, 'gitlab.io': 1,
        'pages.dev': 1, 'workers.dev': 1, 'web.app': 1, 'firebaseapp.com': 1,
        'blogspot.com': 1, 'wordpress.com': 1, 'wixsite.com': 1, 'weebly.com': 1,
        'squarespace.com': 1, 'godaddysites.com': 1, 'myshopify.com': 1,
        'carrd.co': 1, 'notion.site': 1, 'notionso.com': 1, 'linktr.ee': 1,
        'bit.ly': 1, 'tinyurl.com': 1, 't.me': 1, 'discord.gg': 1,
        'glitch.me': 1, 'replit.app': 1, 'replit.dev': 1, 'repl.co': 1,
        'herokuapp.com': 1, 'onrender.com': 1, 'render.com': 1, 'fly.dev': 1,
        'surge.sh': 1, 'neocities.org': 1, '000webhostapp.com': 1,
        'infinityfreeapp.com': 1, 'forms.gle': 1, 'sites.google.com': 1
    };

    // Placeholder for a spelled-out "dot". Never a dot itself, so the legacy
    // dotted-domain regex cannot see "red dot app" as "red.app".
    var GAP_MARK = '\u0001';

    function normalize(text) {
        var s = String(text || '');
        try { s = s.normalize('NFKC'); } catch (e) { /* ES2019 fallback below */ }
        // Unicode full stops / bullet separators used in place of a dot.
        s = s.replace(/[\u3002\uFF0E\uFF61\u2024\uFE52\u00B7\u2022\u22C5\u30FB\uFF65]/g, '.');
        // "[.]", "(dot)", "{DOT}", "<dot>".
        s = s.replace(/[\[\(\{<]\s*(?:\.|d[o0]t)\s*[\]\)\}>]/gi, '.');
        // Glued uppercase DOT ("netlifyDOTapp", "NETLIFYDOTAPP").
        s = s.replace(/([A-Za-z0-9])\s*DOT\s*(?=[A-Za-z0-9])/g, '$1' + GAP_MARK);
        // Spaced "dot" ("netlify dot app"), but not "dotnet"/"using dotnet".
        s = s.replace(/\s+dot\s+/gi, GAP_MARK);
        // Zero-width / soft-hyphen characters used to split words.
        s = s.replace(/[\u200B-\u200D\u2060\uFEFF\u00AD\u180E]/g, '');
        // A missing space after a full stop ("sent.It would", "world.It is")
        // is sentence punctuation, not a domain. Restore the space before the
        // text is lowercased, while the capital letter still identifies a new
        // sentence.
        s = s.replace(/([.!?])([A-Z])/g, '$1 $2');
        return s.toLowerCase();
    }

    // How two consecutive labels are separated.
    //   break   - a path/query starts here, so the hostname ends before it
    //   dot     - a real dot (possibly padded with spaces)
    //   dotword - a spelled-out "dot"
    //   space   - whitespace only
    //   obf     - commas, brackets, colons, pipes, ... (URL obfuscation)
    function gapKind(gap) {
        // Quotes are punctuation around a word, not URL obfuscation. Treat
        // them as spaces so `"Announcements" app` is two ordinary words
        // instead of a quoted hostname (reported 2026-11-14: "fix chat all
        // things are links").
        gap = String(gap || '').replace(/["'\u2018\u2019\u201C\u201D\u00AB\u00BB`]/g, ' ');
        if (!gap) return 'glued';
        if (/[\/\\?&#=]/.test(gap)) return 'break';
        if (gap.indexOf(GAP_MARK) !== -1) {
            return /^[\s\u0001.]*$/.test(gap) ? 'dotword' : 'obf';
        }
        if (/^[\s.]*$/.test(gap)) return gap.indexOf('.') !== -1 ? 'dot' : 'space';
        return 'obf';
    }

    // Splits the normalised text into runs of labels joined by dot-like
    // separators. A slash/query closes the run (and is remembered, because a
    // trailing slash is a strong "this is a link" signal).
    function collectRuns(t) {
        var atomRe = /[a-z0-9]+(?:-[a-z0-9]+)*/g;
        var atoms = [];
        var m;
        while ((m = atomRe.exec(t)) !== null) {
            atoms.push({
                text: m[0],
                start: m.index,
                end: m.index + m[0].length,
                // A label directly after "@" is an @mention, not a hostname.
                mention: m.index > 0 && t.charAt(m.index - 1) === '@'
            });
        }

        var runs = [];
        var run = { labels: [], mentions: [], gaps: [], end: 0, slash: false };
        for (var i = 0; i < atoms.length; i++) {
            if (!run.labels.length) {
                run.labels.push(atoms[i].text);
                run.mentions.push(atoms[i].mention);
                run.end = atoms[i].end;
                continue;
            }
            var gap = t.slice(run.end, atoms[i].start);
            var kind = gapKind(gap);
            // A period followed by whitespace (but no whitespace before it)
            // ends a sentence: do not join "app. app crashed" into one
            // potential hostname run. "example . com" keeps its space before
            // the dot, so it is still treated as an obfuscated domain.
            if (kind === 'break' || (kind === 'dot' && /^\.+\s+$/.test(gap))) {
                run.slash = /[\/\\]/.test(gap);
                runs.push(run);
                run = { labels: [atoms[i].text], mentions: [atoms[i].mention], gaps: [], end: atoms[i].end, slash: false };
                continue;
            }
            run.labels.push(atoms[i].text);
            run.mentions.push(atoms[i].mention);
            run.gaps.push(kind);
            run.end = atoms[i].end;
        }
        if (run.labels.length) {
            if (t.charAt(run.end) === '/') run.slash = true;
            runs.push(run);
        }
        return runs;
    }

    // A known hosting pair anywhere in the window ("netlify app",
    // "discord gg") is decisive even without punctuation.
    function hasHostSuffix(labels) {
        for (var i = 0; i < labels.length - 1; i++) {
            if (HOST_SUFFIXES[labels[i] + '.' + labels[i + 1]]) return true;
        }
        return false;
    }

    function hasDomainSignal(labels) {
        for (var i = 0; i < labels.length - 1; i++) {
            if (/[0-9]/.test(labels[i]) || labels[i].indexOf('-') !== -1) return true;
        }
        return false;
    }

    function windowIsLink(labels, kinds, atEnd, mentions) {
        var n = labels.length;
        var last = labels[n - 1];
        if (!TLD_RE.test(last)) return false;

        // "@alice123 no way" / "@alice123 app is down" are mentions followed by
        // ordinary words, even though the numeric handle looks like a host
        // signal. Never treat a window containing an @mention as a domain.
        if (mentions) {
            for (var mi = 0; mi < mentions.length; mi++) {
                if (mentions[mi]) return false;
            }
        }

        var allSpace = true;
        var allDot = true;
        for (var i = 0; i < kinds.length; i++) {
            if (kinds[i] !== 'space') allSpace = false;
            if (kinds[i] !== 'dot') allDot = false;
        }
        // Real dots are covered by the legacy dotted-domain check, which also
        // keeps its historical sentence-boundary behaviour.
        if (allDot) return false;

        // A hosting suffix or "www" is enough on its own, even mid-sentence.
        if (hasHostSuffix(labels) || labels[0] === 'www') return true;

        // Everything below describes a bare "word word tld" shape, which is
        // also how ordinary sentences look. Only the end of the run is safe:
        // "visit example com" (com ends the message) is a link, while
        // "jogos online com amigos" (com is followed by another word) is not.
        if (!atEnd) return false;

        // A digit or hyphen in the earlier labels makes the run host-shaped
        // ("my-site com", "alice123.net"), but only for real TLDs: "2 app",
        // "1st, it and" and "15, to" are prose.
        if (hasDomainSignal(labels) && STRONG_TLDS[last] && !WORD_TLDS[last]) return true;

        if (n === 2) {
            if (labels[0].length < 4 || WORD_TLDS[last]) return false;
            if (allSpace) {
                // "visit example com" (but not "the app" / "great net" /
                // "I love this online").
                return /^(?:com|net|org)$/.test(last);
            }
            // "example,com" / "my site is example,com" / "example-1,io".
            return STRONG_TLDS[last];
        }

        // Three or four bare labels are only a link with a host signal (handled
        // above) or a hosting suffix; otherwise they are a sentence.
        return false;
    }

    function runIsLink(run) {
        var n = run.labels.length;
        // Only windows of 2-4 labels: a link in a sentence is short, and this
        // keeps "a. b. c. d" style prose from matching.
        for (var len = 2; len <= 4; len++) {
            for (var start = 0; start + len <= n; start++) {
                var end = start + len - 1;
                if (windowIsLink(
                    run.labels.slice(start, end + 1),
                    run.gaps.slice(start, end),
                    end === n - 1,
                    run.mentions.slice(start, end + 1)
                )) {
                    return true;
                }
            }
        }
        return false;
    }

    // A dotted domain, with sentence punctuation excluded. The original check
    // was a bare /label.tld/ regex, so ordinary chat was rejected whenever a
    // sentence ended in a word that is also a TLD ("I like it. In fact",
    // "thanks. no problem", "@alice123. me too"). Those are the exact false
    // positives reported on 2026-11-01, 2026-11-03 and 2026-11-09.
    //
    // Rules:
    //   * A dot followed by a space is sentence punctuation, unless there is
    //     also a space before it ("example . me") or a real host signal.
    //   * TLDs that are ordinary words ("me", "in", "at", "no", ...) need a
    //     host signal or a 4+ character first label before they count.
    //   * Non-word TLDs ("com", "net", "app", ...) keep the old behaviour.
    function dottedDomainIsLink(t) {
        var m;
        DOTTED_RE.lastIndex = 0;
        while ((m = DOTTED_RE.exec(t)) !== null) {
            var left = m[1];
            var gapBefore = m[2];
            var gapAfter = m[3];
            var tld = m[4];
            var wordTld = !!WORD_TLDS[tld];
            var signal = /[0-9]/.test(left) || left.indexOf('-') !== -1 || left === 'www';

            // A dot followed by a space (but not preceded by one) is a
            // sentence period, whatever follows: "I opened the app. app
            // crashed", "@alice123. app is down". "www. com" is the exception.
            if (gapAfter && !gapBefore) {
                if (left === 'www') return true;
                continue;
            }
            // "do .mobi(Amazon), .epub(Kobo)": a file extension is preceded by
            // a space and a short ordinary word, so it is not a hostname.
            if (gapBefore && !gapAfter && !signal && left.length < 4) continue;
            // A word-like TLD followed by more prose ("emojis.it would",
            // "example.me now") is a missing space after a full stop. A real
            // domain ends the sentence, has a path, or has a host signal.
            if (wordTld && !signal) {
                var rest = t.slice(m.index + m[0].length);
                if (/^\s*[a-z0-9]/i.test(rest)) continue;
            }
            if (!wordTld) return true;
            if (signal) return true;
            // "example.me" / "example . me" are domain-shaped; "it.in" is not.
            if (left.length >= 4) return true;
        }
        return false;
    }

    function dottedIpIsLink(t) {
        var m;
        IP_RE.lastIndex = 0;
        while ((m = IP_RE.exec(t)) !== null) {
            var ok = true;
            for (var i = 1; i <= 4; i++) {
                if (parseInt(m[i], 10) > 255) { ok = false; break; }
            }
            if (ok) return true;
        }
        return false;
    }

    function containsLink(text) {
        if (!text) return false;
        var t = normalize(text);
        if (PROTOCOL_RE.test(t)) return true;
        if (/\bwww\s*\./.test(t)) return true;
        if (dottedDomainIsLink(t)) return true;
        if (dottedIpIsLink(t)) return true;

        var runs = collectRuns(t);
        for (var i = 0; i < runs.length; i++) {
            if (runIsLink(runs[i])) return true;
        }
        return false;
    }

    window.rekindleContainsLink = containsLink;
})();
