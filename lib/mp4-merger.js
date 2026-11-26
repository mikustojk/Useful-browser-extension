/**
 * Pure JS lossless ISO-BMFF (fMP4) muxer for merging Bilibili DASH video + audio (.m4s) streams
 * into a single playable standard .mp4 file without FFmpeg.
 */
(function (root) {
  'use strict';

  function readUint32(bytes, offset) {
    return (
      ((bytes[offset] << 24) |
        (bytes[offset + 1] << 16) |
        (bytes[offset + 2] << 8) |
        bytes[offset + 3]) >>> 0
    );
  }

  function writeUint32(bytes, offset, value) {
    bytes[offset] = (value >>> 24) & 0xff;
    bytes[offset + 1] = (value >>> 16) & 0xff;
    bytes[offset + 2] = (value >>> 8) & 0xff;
    bytes[offset + 3] = value & 0xff;
  }

  function readUint64(bytes, offset) {
    const hi = BigInt(readUint32(bytes, offset));
    const lo = BigInt(readUint32(bytes, offset + 4));
    return (hi << 32n) | lo;
  }

  function writeUint64(bytes, offset, bigVal) {
    const hi = Number((bigVal >> 32n) & 0xffffffffn);
    const lo = Number(bigVal & 0xffffffffn);
    writeUint32(bytes, offset, hi);
    writeUint32(bytes, offset + 4, lo);
  }

  function readType(bytes, offset) {
    return String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3]
    );
  }

  function parseBoxes(bytes, start = 0, end = bytes.byteLength) {
    const boxes = [];
    let offset = start;
    while (offset + 8 <= end) {
      let size = readUint32(bytes, offset);
      const type = readType(bytes, offset + 4);
      let headerSize = 8;

      if (size === 1) {
        if (offset + 16 > end) break;
        const size64 = readUint64(bytes, offset + 8);
        size = Number(size64);
        headerSize = 16;
      } else if (size === 0) {
        size = end - offset;
      }

      if (size < headerSize || offset + size > end) {
        break;
      }

      boxes.push({
        type,
        offset,
        size,
        headerSize,
        payloadOffset: offset + headerSize,
        endOffset: offset + size,
      });
      offset += size;
    }
    return boxes;
  }

  function cloneBoxBytes(bytes, box) {
    return bytes.slice(box.offset, box.endOffset);
  }

  function makeBox(type, children) {
    let payloadLen = 0;
    for (const child of children) {
      payloadLen += child.byteLength;
    }
    const out = new Uint8Array(8 + payloadLen);
    writeUint32(out, 0, out.byteLength);
    for (let i = 0; i < 4; i++) {
      out[4 + i] = type.charCodeAt(i);
    }
    let pos = 8;
    for (const child of children) {
      out.set(child, pos);
      pos += child.byteLength;
    }
    return out;
  }

  function createDefaultFtyp() {
    const data = new Uint8Array(24);
    // major_brand: mp42, minor_version: 0, compatible: mp42, isom, iso5, dash
    const brands = ['mp42', '\x00\x00\x00\x00', 'mp42', 'isom', 'iso5', 'dash'];
    let pos = 0;
    for (const str of brands) {
      for (let i = 0; i < 4; i++) {
        data[pos++] = str.charCodeAt(i);
      }
    }
    return makeBox('ftyp', [data]);
  }

  function createDefaultTrex(trackId) {
    const payload = new Uint8Array(24);
    // version/flags = 0 (bytes 0..3)
    writeUint32(payload, 4, trackId);
    writeUint32(payload, 8, 1); // default_sample_description_index = 1
    return makeBox('trex', [payload]);
  }

  function findChildBox(bytes, parentBox, targetType) {
    const children = parseBoxes(bytes, parentBox.payloadOffset, parentBox.endOffset);
    return children.find((b) => b.type === targetType) || null;
  }

  function findAllChildBoxes(bytes, parentBox, targetType) {
    const children = parseBoxes(bytes, parentBox.payloadOffset, parentBox.endOffset);
    return children.filter((b) => b.type === targetType);
  }

  function getTrakHandlerType(bytes, trakBox) {
    const mdia = findChildBox(bytes, trakBox, 'mdia');
    if (!mdia) return null;
    const hdlr = findChildBox(bytes, mdia, 'hdlr');
    if (!hdlr || hdlr.endOffset - hdlr.payloadOffset < 12) return null;
    return readType(bytes, hdlr.payloadOffset + 8);
  }

  function pickTrack(bytes, moovBox, preferredHandler) {
    const traks = findAllChildBoxes(bytes, moovBox, 'trak');
    if (traks.length === 0) {
      throw new Error(`Missing trak box for ${preferredHandler}`);
    }
    const matched = traks.find((t) => getTrakHandlerType(bytes, t) === preferredHandler);
    return matched || traks[0];
  }

  function getTrakTimescale(bytes, trakBox) {
    const mdia = findChildBox(bytes, trakBox, 'mdia');
    if (!mdia) return 1000;
    const mdhd = findChildBox(bytes, mdia, 'mdhd');
    if (!mdhd) return 1000;
    const version = bytes[mdhd.payloadOffset];
    const tsOffset = version === 1 ? mdhd.payloadOffset + 20 : mdhd.payloadOffset + 12;
    if (tsOffset + 4 > mdhd.endOffset) return 1000;
    return readUint32(bytes, tsOffset) || 1000;
  }

  function patchClonedTrakTrackId(trakBytes, newTrackId) {
    const rootBox = parseBoxes(trakBytes, 0, trakBytes.byteLength)[0];
    const tkhd = findChildBox(trakBytes, rootBox, 'tkhd');
    if (!tkhd) {
      throw new Error('Missing tkhd box in trak');
    }
    const version = trakBytes[tkhd.payloadOffset];
    // Enable track_enabled (0x01) | track_in_movie (0x02)
    trakBytes[tkhd.payloadOffset + 3] = trakBytes[tkhd.payloadOffset + 3] | 0x03;
    const idOffset = version === 1 ? tkhd.payloadOffset + 20 : tkhd.payloadOffset + 12;
    writeUint32(trakBytes, idOffset, newTrackId);
    return trakBytes;
  }

  function getTrakTrackId(bytes, trakBox) {
    const tkhd = findChildBox(bytes, trakBox, 'tkhd');
    if (!tkhd) return 1;
    const version = bytes[tkhd.payloadOffset];
    const idOffset = version === 1 ? tkhd.payloadOffset + 20 : tkhd.payloadOffset + 12;
    return readUint32(bytes, idOffset);
  }

  function extractPatchedTrex(bytes, moovBox, sourceTrackId, targetTrackId) {
    const mvex = findChildBox(bytes, moovBox, 'mvex');
    if (!mvex) {
      return createDefaultTrex(targetTrackId);
    }
    const trexes = findAllChildBoxes(bytes, mvex, 'trex');
    if (trexes.length === 0) {
      return createDefaultTrex(targetTrackId);
    }
    let chosen = trexes.find((t) => readUint32(bytes, t.payloadOffset + 4) === sourceTrackId);
    if (!chosen) chosen = trexes[0];
    const cloned = cloneBoxBytes(bytes, chosen);
    const box = parseBoxes(cloned, 0, cloned.byteLength)[0];
    writeUint32(cloned, box.payloadOffset + 4, targetTrackId);
    return cloned;
  }

  function extractFragments(bytes, trackId, timescale) {
    const topBoxes = parseBoxes(bytes, 0, bytes.byteLength);
    const fragments = [];

    for (let i = 0; i < topBoxes.length; i++) {
      const box = topBoxes[i];
      if (box.type !== 'moof') continue;

      const moofBytes = cloneBoxBytes(bytes, box);
      const mdatBoxes = [];
      let j = i + 1;
      while (j < topBoxes.length) {
        const next = topBoxes[j];
        if (next.type === 'mdat') {
          mdatBoxes.push(bytes.subarray(next.offset, next.endOffset));
          j++;
        } else if (next.type === 'free' || next.type === 'skip') {
          j++;
        } else {
          break;
        }
      }
      i = j - 1;

      if (mdatBoxes.length === 0) continue;

      // Read tfdt baseMediaDecodeTime for sorting
      const moofParsed = parseBoxes(moofBytes, 0, moofBytes.byteLength)[0];
      const trafs = findAllChildBoxes(moofBytes, moofParsed, 'traf');
      let decodeTimeBig = 0n;
      if (trafs.length > 0) {
        const tfdt = findChildBox(moofBytes, trafs[0], 'tfdt');
        if (tfdt) {
          const version = moofBytes[tfdt.payloadOffset];
          if (version === 1) {
            decodeTimeBig = readUint64(moofBytes, tfdt.payloadOffset + 4);
          } else {
            decodeTimeBig = BigInt(readUint32(moofBytes, tfdt.payloadOffset + 4));
          }
        }
      }

      fragments.push({
        trackId,
        origMoofOffset: box.offset,
        moofBytes,
        mdatBoxes,
        decodeTimeSec: Number(decodeTimeBig) / timescale,
        origIndex: fragments.length,
      });
    }

    return fragments;
  }

  function patchFragmentInPlace(fragment, seqNum, currentFileOffset) {
    const moofBytes = fragment.moofBytes;
    const moofBox = parseBoxes(moofBytes, 0, moofBytes.byteLength)[0];

    const mfhd = findChildBox(moofBytes, moofBox, 'mfhd');
    if (mfhd && mfhd.payloadOffset + 8 <= mfhd.endOffset) {
      writeUint32(moofBytes, mfhd.payloadOffset + 4, seqNum);
    }

    const trafs = findAllChildBoxes(moofBytes, moofBox, 'traf');
    for (const traf of trafs) {
      const tfhd = findChildBox(moofBytes, traf, 'tfhd');
      if (!tfhd || tfhd.payloadOffset + 8 > tfhd.endOffset) continue;

      const flags =
        (moofBytes[tfhd.payloadOffset + 1] << 16) |
        (moofBytes[tfhd.payloadOffset + 2] << 8) |
        moofBytes[tfhd.payloadOffset + 3];

      writeUint32(moofBytes, tfhd.payloadOffset + 4, fragment.trackId);

      // If base-data-offset-present (0x000001), shift base_data_offset in-place
      if ((flags & 0x000001) !== 0 && tfhd.payloadOffset + 16 <= tfhd.endOffset) {
        const origBaseOffset = readUint64(moofBytes, tfhd.payloadOffset + 8);
        const newBaseOffset =
          origBaseOffset - BigInt(fragment.origMoofOffset) + currentFileOffset;
        writeUint64(moofBytes, tfhd.payloadOffset + 8, newBaseOffset);
      }
    }
  }

  /**
   * Merge separated Bilibili DASH video fMP4 and audio fMP4 into an array of Uint8Array chunks.
   * @param {Uint8Array} videoBytes
   * @param {Uint8Array} audioBytes
   * @returns {Uint8Array[]}
   */
  function mergeDashStreams(videoBytes, audioBytes) {
    if (!(videoBytes instanceof Uint8Array)) {
      videoBytes = new Uint8Array(videoBytes);
    }
    if (!(audioBytes instanceof Uint8Array)) {
      audioBytes = new Uint8Array(audioBytes);
    }

    const videoTop = parseBoxes(videoBytes, 0, videoBytes.byteLength);
    const audioTop = parseBoxes(audioBytes, 0, audioBytes.byteLength);

    const videoFtyp = videoTop.find((b) => b.type === 'ftyp');
    const ftypBytes = videoFtyp ? cloneBoxBytes(videoBytes, videoFtyp) : createDefaultFtyp();

    const videoMoov = videoTop.find((b) => b.type === 'moov');
    const audioMoov = audioTop.find((b) => b.type === 'moov');
    if (!videoMoov || !audioMoov) {
      throw new Error('DASH 流缺少 moov 头部信息，无法进行前端混流');
    }

    const mvhdBox = findChildBox(videoBytes, videoMoov, 'mvhd');
    if (!mvhdBox) {
      throw new Error('视频 moov 缺少 mvhd');
    }
    const newMvhd = cloneBoxBytes(videoBytes, mvhdBox);
    // next_track_ID is always the last 4 bytes of mvhd
    writeUint32(newMvhd, newMvhd.byteLength - 4, 3);

    const videoTrakBox = pickTrack(videoBytes, videoMoov, 'vide');
    const audioTrakBox = pickTrack(audioBytes, audioMoov, 'soun');

    const origVideoTrackId = getTrakTrackId(videoBytes, videoTrakBox);
    const origAudioTrackId = getTrakTrackId(audioBytes, audioTrakBox);

    const videoTimescale = getTrakTimescale(videoBytes, videoTrakBox);
    const audioTimescale = getTrakTimescale(audioBytes, audioTrakBox);

    const newVideoTrak = patchClonedTrakTrackId(cloneBoxBytes(videoBytes, videoTrakBox), 1);
    const newAudioTrak = patchClonedTrakTrackId(cloneBoxBytes(audioBytes, audioTrakBox), 2);

    const videoTrex = extractPatchedTrex(videoBytes, videoMoov, origVideoTrackId, 1);
    const audioTrex = extractPatchedTrex(audioBytes, audioMoov, origAudioTrackId, 2);
    const newMvex = makeBox('mvex', [videoTrex, audioTrex]);

    const mergedMoov = makeBox('moov', [newMvhd, newVideoTrak, newAudioTrak, newMvex]);

    const videoFragments = extractFragments(videoBytes, 1, videoTimescale);
    const audioFragments = extractFragments(audioBytes, 2, audioTimescale);
    const allFragments = videoFragments.concat(audioFragments);

    allFragments.sort((a, b) => {
      if (a.decodeTimeSec !== b.decodeTimeSec) {
        return a.decodeTimeSec - b.decodeTimeSec;
      }
      if (a.trackId !== b.trackId) {
        return a.trackId - b.trackId;
      }
      return a.origIndex - b.origIndex;
    });

    const chunks = [ftypBytes, mergedMoov];
    let currentFileOffset = BigInt(ftypBytes.byteLength + mergedMoov.byteLength);
    let seqNum = 1;

    for (const frag of allFragments) {
      patchFragmentInPlace(frag, seqNum++, currentFileOffset);
      chunks.push(frag.moofBytes);
      currentFileOffset += BigInt(frag.moofBytes.byteLength);
      for (const mdat of frag.mdatBoxes) {
        chunks.push(mdat);
        currentFileOffset += BigInt(mdat.byteLength);
      }
    }

    return chunks;
  }

  const api = {
    parseBoxes,
    mergeDashStreams,
    readUint32,
    readUint64,
    readType,
  };

  root.Mp4Merger = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
