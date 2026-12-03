/*
 * Shared Guess Who data and pixel-face renderer.
 *
 * Loaded by guesswho.html (1P), 2pguesswho.html (local pass-and-play) and
 * liveguesswho.html (online). Keep the 16 characters' nine-bit attribute
 * combinations unique: asking every question must identify exactly one person.
 * E-ink rules: inline SVG only, no emoji, no canvas, no animation.
 */
(function () {
    'use strict';

    var QUESTIONS = [
        { key: 'glasses', label: 'Glasses?' },
        { key: 'hat', label: 'Hat?' },
        { key: 'bald', label: 'Bald?' },
        { key: 'longHair', label: 'Long hair?' },
        { key: 'curlyHair', label: 'Curly hair?' },
        { key: 'beard', label: 'Beard?' },
        { key: 'mustache', label: 'Mustache?' },
        { key: 'smiling', label: 'Smiling?' }
    ];

    // Head/facial variants come from Open Peeps (CC0). Each character's
    // combination of the eight questions is unique, so asking all of them
    // identifies exactly one person.
    var CHARACTERS = [
        { id: 'alex', name: 'Alex', head: 'short1', facial: 'none', glasses: false, smiling: false },
        { id: 'bea', name: 'Bea', head: 'hatBeanie', facial: 'none', glasses: true, smiling: true },
        { id: 'carlo', name: 'Carlo', head: 'short1', facial: 'beard', glasses: false, smiling: true },
        { id: 'dina', name: 'Dina', head: 'long', facial: 'none', glasses: true, smiling: false },
        { id: 'eli', name: 'Eli', head: 'noHair1', facial: 'moustache', glasses: true, smiling: true },
        { id: 'faye', name: 'Faye', head: 'longCurly', facial: 'none', glasses: false, smiling: true },
        { id: 'gus', name: 'Gus', head: 'hatBeanie', facial: 'beard', glasses: false, smiling: false },
        { id: 'hana', name: 'Hana', head: 'long', facial: 'none', glasses: true, smiling: true },
        { id: 'ivan', name: 'Ivan', head: 'noHair1', facial: 'moustache', glasses: false, smiling: false },
        { id: 'jo', name: 'Jo', head: 'hatBeanie', facial: 'none', glasses: false, smiling: true },
        { id: 'kai', name: 'Kai', head: 'short1', facial: 'beard', glasses: true, smiling: false },
        { id: 'lena', name: 'Lena', head: 'long', facial: 'none', glasses: false, smiling: false },
        { id: 'milo', name: 'Milo', head: 'short1', facial: 'moustache', glasses: true, smiling: false },
        { id: 'nina', name: 'Nina', head: 'longCurly', facial: 'none', glasses: true, smiling: false },
        { id: 'omar', name: 'Omar', head: 'noHair1', facial: 'beard', glasses: false, smiling: true },
        { id: 'pia', name: 'Pia', head: 'longCurly', facial: 'moustache', glasses: false, smiling: true }
    ];

    function hasAttr(person, key) {
        if (!person) return false;
        if (key === 'glasses') return person.glasses === true;
        if (key === 'smiling') return person.smiling === true;
        if (key === 'beard') return person.facial === 'beard';
        if (key === 'mustache') return person.facial === 'moustache';
        if (key === 'hat') return person.head === 'hatBeanie' || person.head === 'hatHip';
        if (key === 'bald') return /^noHair/.test(String(person.head || ''));
        if (key === 'longHair') return person.head === 'long';
        if (key === 'curlyHair') return person.head === 'longCurly';
        return false;
    }

    function byId(id) {
        for (var i = 0; i < CHARACTERS.length; i++) {
            if (CHARACTERS[i].id === id) return CHARACTERS[i];
        }
        return null;
    }

    // The cards use local CC0 Open Peeps SVGs. A background crop zooms the
    // head/shoulders instead of shrinking the whole half-body into the frame.
    function faceSvg(person) {
        return '<span class="char-art" aria-hidden="true" style="background-image:url(\'assets/guesswho/heads/' + person.id + '.svg\')"></span>';
    }

    window.GUESSWHO = {
        questions: QUESTIONS,
        characters: CHARACTERS,
        hasAttr: hasAttr,
        byId: byId,
        faceSvg: faceSvg
    };
})();
