# Regenerate: uvx --from cantools python eval/golden/make_vectors.py
import json, pathlib, random
import cantools

random.seed(7)


def fits_be(start, length):
    p = start
    for i in range(length):
        if not 0 <= p < 64:
            return False
        if i < length - 1:
            p = p + 15 if p % 8 == 0 else p - 1
    return True


lines = ['VERSION ""', '', 'NS_ :', '', 'BS_:', '', 'BU_: ECU', '']
cases = []
for i in range(1500):
    le = random.random() < 0.5
    length = random.choice([1, 2, 3, 4, 7, 8, 9, 12, 13, 16, 17, 24, 31, 32, 33, 48, 52, 53, 63, 64])
    while True:
        start = random.randrange(64)
        if (le and start + length <= 64) or (not le and fits_be(start, length)):
            break
    signed = length > 1 and random.random() < 0.4
    factor = random.choice([1, 0.1, 0.5, 0.01, 2.5, 0.001])
    offset = random.choice([0, -40, 100, -0.5, 1000])
    mid = 0x100 + i
    lines += [f'BO_ {mid} M{i}: 8 ECU',
              f' SG_ S{i} : {start}|{length}@{1 if le else 0}{"-" if signed else "+"} ({factor},{offset}) [0|0] "" ECU', '']
    cases.append((mid, bytes(random.randrange(256) for _ in range(8))))

dbc = '\n'.join(lines)
db = cantools.database.load_string(dbc, 'dbc', strict=False)
out = {'source': f'cantools {cantools.__version__}', 'dbc': dbc, 'cases': []}
for mid, data in cases:
    name = db.get_message_by_frame_id(mid).signals[0].name
    raw = db.decode_message(mid, data, decode_choices=False, scaling=False)[name]
    phys = db.decode_message(mid, data, decode_choices=False, scaling=True)[name]
    out['cases'].append({'id': mid, 'data': data.hex(), 'raw': str(raw), 'phys': float(phys)})

pathlib.Path(__file__).with_name('vectors.json').write_text(json.dumps(out) + '\n')
print(f'{len(cases)} vectors')
