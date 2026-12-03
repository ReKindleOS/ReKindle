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
        { key: 'beard', label: 'Beard?' },
        { key: 'mustache', label: 'Mustache?' },
        { key: 'earrings', label: 'Earrings?' },
        { key: 'blonde', label: 'Blonde hair?' },
        { key: 'red', label: 'Red hair?' },
        { key: 'white', label: 'White hair?' },
        { key: 'bald', label: 'Bald?' }
    ];

    var CHARACTERS = [
        { id: 'alex', name: 'Alex', glasses: true, hair: 'black' },
        { id: 'bea', name: 'Bea', hat: true, hair: 'blonde' },
        { id: 'carlo', name: 'Carlo', beard: true, mustache: true, hair: 'black' },
        { id: 'dina', name: 'Dina', earrings: true, hair: 'red' },
        { id: 'eli', name: 'Eli', bald: true, glasses: true, mustache: true },
        { id: 'faye', name: 'Faye', hair: 'blonde', earrings: true },
        { id: 'gus', name: 'Gus', hat: true, beard: true, hair: 'black' },
        { id: 'hana', name: 'Hana', glasses: true, earrings: true, hair: 'black' },
        { id: 'ivan', name: 'Ivan', mustache: true, bald: true },
        { id: 'jo', name: 'Jo', hat: true, hair: 'red' },
        { id: 'kai', name: 'Kai', glasses: true, hat: true, hair: 'black' },
        { id: 'lena', name: 'Lena', glasses: true, hair: 'blonde' },
        { id: 'milo', name: 'Milo', beard: true, glasses: true, hair: 'black' },
        { id: 'nina', name: 'Nina', earrings: true, hair: 'white' },
        { id: 'omar', name: 'Omar', hat: true, mustache: true, bald: true },
        { id: 'pia', name: 'Pia', glasses: true, earrings: true, hair: 'red' }
    ];

    function hasAttr(person, key) {
        if (!person) return false;
        if (key === 'blonde') return person.hair === 'blonde';
        if (key === 'red') return person.hair === 'red';
        if (key === 'white') return person.hair === 'white';
        if (key === 'bald') return person.hair === 'bald' || person.bald === true;
        return !!person[key];
    }

    function byId(id) {
        for (var i = 0; i < CHARACTERS.length; i++) {
            if (CHARACTERS[i].id === id) return CHARACTERS[i];
        }
        return null;
    }

    function hairMarkup(person) {
        var hair = person.hair;
        if (hair === 'bald') return '';
        if (hair === 'black') {
            return '<path d="M7 25 C7 11 33 11 33 25 L29 25 C29 16 11 16 11 25 Z" fill="black" stroke="black" stroke-width="1"/>';
        }
        if (hair === 'red') {
            return '<path d="M7 25 C7 11 33 11 33 25 L29 25 C29 16 11 16 11 25 Z" fill="#777" stroke="black" stroke-width="1"/>' +
                '<path d="M12 18 L17 14 M18 17 L23 13 M24 17 L29 14" stroke="black" stroke-width="1"/>';
        }
        if (hair === 'white') {
            return '<path d="M7 25 C7 11 33 11 33 25 L29 25 C29 16 11 16 11 25 Z" fill="white" stroke="black" stroke-width="2"/>' +
                '<path d="M12 18 L16 15 M18 17 L22 14 M24 18 L28 15" stroke="black" stroke-width="1"/>';
        }
        return '<path d="M7 25 C7 11 33 11 33 25 L29 25 C29 16 11 16 11 25 Z" fill="white" stroke="black" stroke-width="1.5"/>' +
            '<circle cx="14" cy="18" r="0.8" fill="black"/><circle cx="20" cy="16" r="0.8" fill="black"/><circle cx="26" cy="18" r="0.8" fill="black"/>';
    }

    function faceSvg(person) {
        var out = '<svg viewBox="0 0 40 46" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">';
        out += hairMarkup(person);
        if (person.hat) {
            out += '<path d="M6 17 L34 17 L31 8 L9 8 Z" fill="white" stroke="black" stroke-width="2"/>' +
                '<path d="M4 18 L36 18" stroke="black" stroke-width="2"/>';
        }
        out += '<circle cx="20" cy="26" r="11" fill="white" stroke="black" stroke-width="2"/>';
        if (person.beard) {
            out += '<path d="M10 29 Q11 40 20 40 Q29 40 30 29 Q27 36 20 36 Q13 36 10 29 Z" fill="#888" stroke="black" stroke-width="1"/>';
        }
        if (person.mustache) {
            out += '<path d="M14 31 Q20 28 26 31 Q23 34 20 32 Q17 34 14 31 Z" fill="black"/>';
        }
        out += '<circle cx="16" cy="25" r="1.4" fill="black"/>' +
            '<circle cx="24" cy="25" r="1.4" fill="black"/>' +
            '<path d="M16 32 Q20 35 24 32" fill="none" stroke="black" stroke-width="1.5"/>';
        if (person.glasses) {
            out += '<circle cx="16" cy="25" r="4" fill="none" stroke="black" stroke-width="1.5"/>' +
                '<circle cx="24" cy="25" r="4" fill="none" stroke="black" stroke-width="1.5"/>' +
                '<path d="M20 25 H20 M12 24 L8 22 M28 24 L32 22" stroke="black" stroke-width="1.5"/>';
        }
        if (person.earrings) {
            out += '<circle cx="8" cy="30" r="1.6" fill="black"/><circle cx="32" cy="30" r="1.6" fill="black"/>';
        }
        out += '</svg>';
        return out;
    }

    window.GUESSWHO = {
        questions: QUESTIONS,
        characters: CHARACTERS,
        hasAttr: hasAttr,
        byId: byId,
        faceSvg: faceSvg
    };
})();
