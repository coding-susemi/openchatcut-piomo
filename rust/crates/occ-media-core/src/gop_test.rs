use super::*;

fn atom(k: &[u8; 4], b: &[u8]) -> Vec<u8> {
    [(b.len() as u32 + 8).to_be_bytes().as_slice(), k, b].concat()
}
fn atoms(k: &[u8; 4], children: &[Vec<u8>]) -> Vec<u8> {
    atom(k, &children.concat())
}
fn time_header(k: &[u8; 4]) -> Vec<u8> {
    atom(
        k,
        &[
            [0; 12].as_slice(),
            &1000u32.to_be_bytes(),
            &3000u32.to_be_bytes(),
        ]
        .concat(),
    )
}
fn full(k: &[u8; 4], v: u8, n: u32, values: &[u32]) -> Vec<u8> {
    let mut b = vec![v, 0, 0, 0];
    b.extend(n.to_be_bytes());
    for x in values {
        b.extend(x.to_be_bytes());
    }
    atom(k, &b)
}
fn movie(sync: Option<Vec<u8>>, composition: Vec<u8>, edits: Vec<u8>) -> Vec<u8> {
    let mut tables = vec![full(b"stts", 0, 2, &[2, 1000, 2, 500]), composition];
    if let Some(s) = sync {
        tables.push(s);
    }
    let video = atoms(
        b"trak",
        &[
            edits,
            atoms(
                b"mdia",
                &[
                    time_header(b"mdhd"),
                    atom(b"hdlr", &[[0; 8].as_slice(), b"vide"].concat()),
                    atoms(b"minf", &[atoms(b"stbl", &tables)]),
                ],
            ),
        ],
    );
    let audio = atoms(
        b"trak",
        &[atoms(
            b"mdia",
            &[atom(b"hdlr", &[[0; 8].as_slice(), b"soun"].concat())],
        )],
    );
    [time_header(b"mvhd"), audio, video].concat()
}
#[test]
fn video_gop_uses_pts_signed_ctts_vfr_sync_and_empty_edit() {
    let ctts = full(b"ctts", 1, 4, &[1, 0, 1, 1000, 1, (-1000i32) as u32, 1, 0]);
    let edts = atoms(
        b"edts",
        &[full(b"elst", 0, 2, &[250, u32::MAX, 65536, 3000, 0, 65536])],
    );
    let moov = movie(Some(full(b"stss", 0, 2, &[1, 3])), ctts, edts);
    let got = track(&moov, &Cancel::new(false)).unwrap().payload;
    let rows: Vec<_> = got
        .chunks_exact(12)
        .map(|b| {
            let tick = i64::from_le_bytes(b[..8].try_into().unwrap());
            let n = u32::from_le_bytes(b[8..].try_into().unwrap());
            (tick, n & 0x7fff_ffff, n >> 31 != 0)
        })
        .collect();
    let expected = [
        (250, 1, true),
        (1250, 3, true),
        (2250, 2, false),
        (2750, 4, false),
    ];
    assert_eq!(
        rows,
        expected.map(|(ms, n, k)| (ms * (TICKS_PER_SECOND / 1000), n, k))
    );
}
#[test]
fn absent_stss_means_all_sync_but_bad_tables_never_guess() {
    let ctts = full(b"ctts", 0, 1, &[4, 0]);
    let pass = || atom(b"free", &[]);
    let m = movie(None, ctts.clone(), pass());
    let reply = track(&m, &Cancel::new(false)).unwrap();
    assert!(reply.payload.chunks_exact(12).all(|b| b[11] & 0x80 != 0));
    let cancel = Cancel::new(false);
    for m in [
        movie(Some(full(b"stss", 0, 1, &[5])), ctts.clone(), pass()),
        movie(Some(full(b"stss", 0, 2, &[3, 1])), ctts.clone(), pass()),
        movie(None, full(b"ctts", 0, 1, &[5, 0]), pass()),
        movie(None, full(b"ctts", 0, 1, &[3, 0]), pass()),
        movie(
            None,
            ctts.clone(),
            atoms(b"edts", &[full(b"elst", 0, 1, &[50, 0, 0])]),
        ),
        [m.clone(), atom(b"mvex", &[])].concat(),
        [m, vec![0, 0, 0, 16, b'f', b'r', b'e', b'e']].concat(),
    ] {
        assert!(track(&m, &cancel).is_err());
    }
    assert!(extent(&[255u8; 16], 64).is_err());
    assert!(
        extent(
            &[
                1u32.to_be_bytes().as_slice(),
                b"moov",
                &u64::MAX.to_be_bytes()
            ]
            .concat(),
            64
        )
        .is_err()
    );
}
