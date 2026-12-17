export function mediaUrl(value) {
    if (typeof value !== 'string' || !value)
        return undefined;
    try {
        const url = new URL(value);
        if (url.protocol === 'https:' && !url.username && !url.password)
            return value;
    }
    catch { }
    return undefined;
}
export function normalizeMediaImages(input = []) {
    if (!Array.isArray(input))
        return [];
    const result = new Map();
    for (const item of input) {
        const url = mediaUrl(item?.url);
        if (!url)
            continue;
        const image = { ...result.get(url), url };
        if (typeof item.width === 'number' &&
            Number.isSafeInteger(item.width) &&
            item.width > 0)
            image.width = item.width;
        if (typeof item.height === 'number' &&
            Number.isSafeInteger(item.height) &&
            item.height > 0)
            image.height = item.height;
        result.set(url, image);
    }
    return [...result.values()];
}
/** Preserve supplied date precision and reject impossible calendar dates. */
export function normalizeReleaseDate(value, precision) {
    if (typeof value !== 'string')
        return undefined;
    const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(value.trim());
    if (!match)
        return undefined;
    const year = Number(match[1]);
    const month = match[2] === undefined ? undefined : Number(match[2]);
    const day = match[3] === undefined ? undefined : Number(match[3]);
    if (year < 1 || (month !== undefined && (month < 1 || month > 12)))
        return undefined;
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    if (day !== undefined && (day < 1 || month === undefined ||
        day > ([31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0)))
        return undefined;
    if (precision === 'year')
        return match[1];
    if (precision === 'month')
        return month === undefined ? undefined : match[1] + '-' + match[2];
    if (precision === 'day' && day === undefined)
        return undefined;
    return match[0];
}
function normalizeEntity(input) {
    const name = typeof input.name === 'string' ? input.name.trim() : undefined;
    const id = typeof input.id === 'string' || typeof input.id === 'number'
        ? String(input.id).trim()
        : undefined;
    const artwork = normalizeMediaImages(input.artwork);
    const banners = normalizeMediaImages(input.banners);
    return {
        ...(name ? { name } : {}),
        ...(id ? { id } : {}),
        ...(artwork.length ? { artwork } : {}),
        ...(banners.length ? { banners } : {})
    };
}
function colorHex(value) {
    return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)
        ? value.toUpperCase()
        : undefined;
}
function colorRecord(value) {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : undefined;
}
/** Validate provider palette values without inventing missing colors or contrast ratios. */
export function normalizeMediaPalette(value) {
    const source = colorRecord(value);
    if (!source)
        return undefined;
    const palette = {};
    for (const mode of ['dark', 'light']) {
        const raw = colorRecord(source[mode]);
        if (!raw)
            continue;
        const theme = {};
        const base = colorHex(raw.encoreBaseSetTextColor);
        if (base)
            theme.encoreBaseSetTextColor = base;
        for (const level of [
            'minContrast',
            'highContrast',
            'higherContrast'
        ]) {
            const input = colorRecord(raw[level]);
            if (!input)
                continue;
            const colors = {};
            for (const key of [
                'backgroundBase',
                'backgroundTintedBase',
                'textBase',
                'textBrightAccent',
                'textSubdued'
            ]) {
                const hex = colorHex(input[key]);
                if (hex)
                    colors[key] = hex;
            }
            if (Object.keys(colors).length)
                theme[level] = colors;
        }
        if (Object.keys(theme).length)
            palette[mode] = theme;
    }
    if (!palette.dark && !palette.light)
        return undefined;
    if ((source.bestFit === 'dark' || source.bestFit === 'light') &&
        palette[source.bestFit])
        palette.bestFit = source.bestFit;
    return palette;
}
/** Adds only valid, provider-supplied identifiers, colors and credits. */
export function mediaDetails(input) {
    const identifiers = {};
    const rawIsrc = input.identifiers?.isrc;
    if (typeof rawIsrc === 'string') {
        const isrc = rawIsrc.trim().replace(/-/g, '').toUpperCase();
        if (/^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$/.test(isrc))
            identifiers.isrc = isrc;
    }
    for (const key of ['upc', 'ean']) {
        const raw = input.identifiers?.[key];
        if (typeof raw === 'string' && /^[0-9]{8,14}$/.test(raw.trim()))
            identifiers[key] = raw.trim();
    }
    const colors = {};
    if (input.colors && typeof input.colors === 'object') {
        const source = input.colors;
        for (const key of ['dark', 'light', 'raw']) {
            const value = source[key];
            if (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value))
                colors[key] = value.toUpperCase();
        }
        const palette = normalizeMediaPalette(source.palette);
        if (palette)
            colors.palette = palette;
    }
    const credits = [];
    for (const credit of Array.isArray(input.credits) ? input.credits : []) {
        if (typeof credit?.name !== 'string' || typeof credit?.role !== 'string')
            continue;
        const name = credit.name.trim();
        const role = credit.role.trim();
        if (name &&
            role &&
            !credits.some((item) => item.name === name && item.role === role))
            credits.push({ name, role });
    }
    return {
        ...(Object.keys(identifiers).length ? { identifiers } : {}),
        ...(Object.keys(colors).length ? { colors } : {}),
        ...(credits.length ? { credits } : {})
    };
}
/** Normalizes provider-supplied entities without making network requests. */
export function buildTrackMedia(provider, input) {
    const artists = [];
    for (const raw of Array.isArray(input.artists) ? input.artists : []) {
        if (!raw || typeof raw !== 'object')
            continue;
        const artist = normalizeEntity(raw);
        if (artist.name)
            artists.push({ ...artist, name: artist.name });
    }
    const albumDate = normalizeReleaseDate(input.album?.releaseDate);
    const releaseDate = normalizeReleaseDate(input.releaseDate);
    const album = input.album
        ? { ...normalizeEntity(input.album), ...(albumDate ? { releaseDate: albumDate } : {}) }
        : undefined;
    const motionUrl = mediaUrl(input.motionArtworkUrl);
    const artwork = normalizeMediaImages(input.artwork);
    const channel = input.channel ? normalizeEntity(input.channel) : undefined;
    return {
        provider,
        artists,
        ...mediaDetails(input),
        ...(releaseDate ? { catalog: { releaseDate } } : {}),
        ...(album && Object.keys(album).length ? { album } : {}),
        ...(motionUrl ? { motionArtwork: { url: motionUrl } } : {}),
        ...(artwork.length ? { artwork } : {}),
        ...(channel && Object.keys(channel).length ? { channel } : {})
    };
}
