import {
  camposFaltandoNaTransfusao,
  dataIso,
  exigirIdentificacao,
  sanitizarFicha,
} from './ficha-sanitize.js';

/** O que uma IA deveria devolver para a ficha de exemplo (Fulana Vidal). */
const respostaIa = {
  paciente: {
    nome: 'Fulana Vidal',
    prontuario: 8934,
    dataNascimento: '1993-05-11',
    racaCor: 'Branco',
    aboRh: 'O+',
    diagnostico: 'Anemia Falciforme',
    nomeMae: 'Marina Tolentino',
  },
  transfusoes: [
    {
      dataEnvio: '05/05/2026',
      tipoHemocomponente: 'CHDF',
      numeroDoacao: '0152 2604 18058',
      grsRhd: 'O Pos',
      volMl: '235',
      testesPai: 'NR',
      provaCruzada: 'nr',
      cidadeDestino: 'Cuiabá',
      ufDestino: 'mt',
      responsavelLiberacao: 'Marcia',
    },
  ],
  pesquisas: [
    {
      data: '2026-09-15',
      gs: 'O',
      rh: 'Positivo',
      tad: 'Negativo',
      pai: 'Negativo',
      autocontrole: 'Negativo',
      interpretacao: null,
      responsavel: 'Nevair B. de Freitas',
    },
  ],
};

describe('sanitizarFicha', () => {
  it('converte a resposta da IA para os tipos do banco', () => {
    const ficha = sanitizarFicha(respostaIa);

    expect(ficha.paciente.nome).toBe('FULANA VIDAL');
    expect(ficha.paciente.prontuario).toBe(8934);
    expect(ficha.transfusoes[0]).toMatchObject({
      dataEnvio: '2026-05-05', // dd/mm/aaaa → aaaa-mm-dd
      numeroDoacao: '0152260418058', // só dígitos, zero à esquerda mantido
      volMl: 235, // texto → número
      provaCruzada: 'NAO_REALIZADO',
      grsRhd: 'O_POSITIVO', // "O Pos" → enum do banco
      ufDestino: 'MT',
    });
    expect(ficha.paciente).toMatchObject({ raca: 'BRANCO', aboRh: 'O_POSITIVO' });
    expect(ficha.pesquisas[0]).toMatchObject({
      dataPesquisa: '2026-09-15', // "data" antigo também é aceito
      gs: 'O',
      rh: 'POSITIVO',
      pai: 'NEGATIVO',
    });
  });

  it('guarda cada anticorpo da pesquisa com data e classe', () => {
    const [doTexto] = sanitizarFicha({
      pesquisas: [{ especificidade: 'Anti-E, anti-K e Anti-c' }],
    }).pesquisas;
    expect(doTexto.anticorpos).toEqual([
      { especificidade: 'Anti-E', data: null, classe: null },
      { especificidade: 'anti-K', data: null, classe: null },
      { especificidade: 'Anti-c', data: null, classe: null },
    ]);

    const [daLista] = sanitizarFicha({
      pesquisas: [
        {
          especificidade: 'texto antigo',
          anticorpos: [
            { especificidade: 'Anti-D', data: '10/01/2026', classe: 'IgG' },
            { especificidade: ' ', classe: 'IgM' }, // sem nome: descartado
            { especificidade: 'Anti-K', classe: 'IgA' }, // classe inválida: null
          ],
        },
      ],
    }).pesquisas;
    expect(daLista.anticorpos).toEqual([
      { especificidade: 'Anti-D', data: '2026-01-10', classe: 'IGG' },
      { especificidade: 'Anti-K', data: null, classe: null },
    ]);
    expect(daLista.especificidade).toBe('Anti-D, Anti-K'); // derivada da lista
  });

  it('aceita o nome do enum, como o PATCH da revisão envia', () => {
    const ficha = sanitizarFicha({
      paciente: { raca: '3', aboRh: 'AB_NEGATIVO', sexo: 'Feminino' },
      kits: [
        {
          tipo: 'ID-DiaPanel',
          data: '10/12/2025',
          autocontroleLissCoombs: '0',
          autocontroleFrio: ' 1+ ',
          resultados: [{ celula: 1, lissCoombs: '0', frio: '2+' }],
        },
      ],
    });
    expect(ficha.paciente).toMatchObject({ raca: 'PARDO', aboRh: 'AB_NEGATIVO', sexo: 'F' });
    expect(ficha.kits[0]).toMatchObject({
      tipo: 'DIAPANEL',
      dataPesquisa: '2025-12-10',
      autocontroleLissCoombs: '0',
      autocontroleEnzima: null,
      autocontroleFrio: '1+',
    });
    expect(ficha.kits[0].resultados[0]).toEqual({
      celula: 1,
      lissCoombs: '0',
      enzima: null,
      frio: '2+',
    });
  });

  it('recusa leitura ilegível em vez de gravar dados errados', () => {
    const leituraRuim = {
      paciente: {
        nome: 'CC e',
        dataNascimento: '1002-05-11',
        nomeMae: 'q OX Ih NES',
      },
    };
    const ficha = sanitizarFicha(leituraRuim);
    expect(ficha.paciente).toMatchObject({ nome: null, dataNascimento: null, nomeMae: null });
    expect(() => exigirIdentificacao(ficha)).toThrow(/nome do paciente/);
  });

  it('grava o nome do paciente em maiúsculas', () => {
    const ficha = sanitizarFicha({ paciente: { nome: 'Ana Caroline Tolentino Faria' } });
    expect(ficha.paciente.nome).toBe('ANA CAROLINE TOLENTINO FARIA');
  });

  it('aprova sem data de nascimento', () => {
    const ficha = sanitizarFicha({ paciente: { nome: 'Maria da Silva' } });
    expect(() => exigirIdentificacao(ficha)).not.toThrow();
  });

  it('distingue NR (não realizado) de campo vazio ou ilegível', () => {
    const ficha = sanitizarFicha({
      transfusoes: [
        { testesPai: 'Não realizado', provaCruzada: null },
        { testesPai: 'NAO_REALIZADO', provaCruzada: '???' },
      ],
    });
    expect(ficha.transfusoes[0]).toMatchObject({ testesPai: 'NAO_REALIZADO', provaCruzada: null });
    expect(ficha.transfusoes[1]).toMatchObject({ testesPai: 'NAO_REALIZADO', provaCruzada: null });
    expect(camposFaltandoNaTransfusao(ficha.transfusoes[0])).toContain('prova cruzada');
  });

  it('lê a escala W e 1+ a 4+ nos testes (menos prova cruzada)', () => {
    const lidos = ['W', 'Positivo fraco', '1+', 'Positivo 3+', 'POSITIVO_4', 'Positivo', '0', 'NR', '3', '5+'];
    const ficha = sanitizarFicha({ transfusoes: lidos.map((testesPai) => ({ testesPai })) });
    expect(ficha.transfusoes.map((t) => t.testesPai)).toEqual([
      'POSITIVO_W', 'POSITIVO_W', 'POSITIVO_1', 'POSITIVO_3', 'POSITIVO_4', 'POSITIVO', 'NEGATIVO', 'NAO_REALIZADO', null, null,
    ]);
    const pesquisa = sanitizarFicha({ pesquisas: [{ pai: '2+', tad: 'w', autocontrole: '4+', dcScreening: '1+' }] }).pesquisas[0];
    expect(pesquisa).toMatchObject({ pai: 'POSITIVO_2', tad: 'POSITIVO_W', autocontrole: 'POSITIVO_4', dcScreening: 'POSITIVO_1' });
    expect(sanitizarFicha({ transfusoes: [{ provaCruzada: '3+' }] }).transfusoes[0].provaCruzada).toBeNull();
  });

  it('lê a prova cruzada sem aceitar positivo/negativo', () => {
    const ficha = sanitizarFicha({
      transfusoes: ['Compatível', 'incompativel', 'Inconclusivo', 'NR', 'Negativo', 'POSITIVO'].map(
        (provaCruzada) => ({ provaCruzada }),
      ),
    });
    expect(ficha.transfusoes.map((t) => t.provaCruzada)).toEqual([
      'COMPATIVEL', 'INCOMPATIVEL', 'INCONCLUSIVO', 'NAO_REALIZADO', null, null,
    ]);
  });

  it('destino só com instituição vira Cuiabá/MT; sem leitura fica null', () => {
    const ficha = sanitizarFicha({
      transfusoes: [{ instituicaoDestino: 'PS Cuiabá' }, { cidadeDestino: '???', instituicaoDestino: null }],
    });
    expect(ficha.transfusoes[0]).toMatchObject({ cidadeDestino: 'Cuiabá', ufDestino: 'MT', instituicaoDestino: 'PS Cuiabá' });
    expect(ficha.transfusoes[1]).toMatchObject({ instituicaoDestino: null });
  });

  it('recusa resposta que não é objeto', () => {
    expect(() => sanitizarFicha('texto')).toThrow(/objeto/);
  });
});

describe('dataIso', () => {
  it.each([
    ['11/05/1993', '1993-05-11'],
    ['13.12.2024', '2024-12-13'],
    ['2026-09-15', '2026-09-15'],
    ['31/02/2020', null], // dia que não existe
    ['11/05/1002', null], // ano absurdo
    ['ilegível', null],
  ])('%s → %s', (entrada, esperado) => {
    expect(dataIso(entrada)).toBe(esperado);
  });
});
