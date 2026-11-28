import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { lerInstituicaoDto } from '../dtos/instituicao.dto.js';
import { lerFiltroAtivo } from '../utils/validacao.js';
import { UsuarioId } from '../decorators/usuario-id.decorator.js';
import { InstituicaoService } from '../services/instituicao.service.js';

@Controller('instituicoes')
export class InstituicoesController {
  constructor(private readonly instituicoes: InstituicaoService) {}

  /** GET /api/instituicoes?ativo=true — ativo=true só ativas (select das fichas), false só inativas, sem ele todas. */
  @Get()
  listar(@Query('ativo') ativo?: string) {
    return this.instituicoes.listar(lerFiltroAtivo(ativo));
  }

  /** GET /api/instituicoes/gerenciamento — ativos e inativos. */
  @Get('gerenciamento')
  listarGerenciamento() {
    return this.instituicoes.listarGerenciamento();
  }

  /** POST /api/instituicoes — { nome }. */
  @Post()
  criar(@Body() body: unknown, @UsuarioId() autorId: number) {
    return this.instituicoes.criar(lerInstituicaoDto(body), autorId);
  }

  /** PATCH /api/instituicoes/:id — { nome }. */
  @Patch(':id')
  alterar(@Param('id', ParseIntPipe) id: number, @Body() body: unknown, @UsuarioId() autorId: number) {
    return this.instituicoes.alterar(id, lerInstituicaoDto(body), autorId);
  }

  @Post(':id/inativar')
  @HttpCode(HttpStatus.OK)
  inativar(@Param('id', ParseIntPipe) id: number, @UsuarioId() autorId: number) {
    return this.instituicoes.definirAtivo(id, false, autorId);
  }

  @Post(':id/reativar')
  @HttpCode(HttpStatus.OK)
  reativar(@Param('id', ParseIntPipe) id: number, @UsuarioId() autorId: number) {
    return this.instituicoes.definirAtivo(id, true, autorId);
  }
}
