import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  DEFAULT_LIMIT,
  DEFAULT_PAGE,
  PaginationQueryDto,
  buildPaginatedResponse,
  normalizePagination,
} from './pagination-query.dto';

describe('PaginationQueryDto', () => {
  it('accepts valid page and limit query parameters', async () => {
    const dto = plainToInstance(PaginationQueryDto, { page: '2', limit: '25' });
    const errors = await validate(dto);
    expect(errors).toHaveLength(0);
    expect(dto.page).toBe(2);
    expect(dto.limit).toBe(25);
  });

  it('rejects page < 1 and limit > 100', async () => {
    const invalidPage = plainToInstance(PaginationQueryDto, { page: '0' });
    expect(await validate(invalidPage)).not.toHaveLength(0);

    const invalidLimit = plainToInstance(PaginationQueryDto, { limit: '101' });
    expect(await validate(invalidLimit)).not.toHaveLength(0);

    const nonNumeric = plainToInstance(PaginationQueryDto, { page: 'abc' });
    expect(await validate(nonNumeric)).not.toHaveLength(0);
  });

  it('normalizes defaults and calculates skip offset', () => {
    expect(normalizePagination()).toEqual({
      page: DEFAULT_PAGE,
      limit: DEFAULT_LIMIT,
      skip: 0,
    });
    expect(normalizePagination({ page: 3, limit: 15 })).toEqual({
      page: 3,
      limit: 15,
      skip: 30,
    });
  });

  it('builds pagination meta accurately including empty and multi-page totals', () => {
    expect(buildPaginatedResponse([], 0, 1, 20).meta).toEqual({
      page: 1,
      limit: 20,
      total: 0,
      totalPages: 0,
      hasNextPage: false,
      hasPreviousPage: false,
    });

    expect(buildPaginatedResponse(['a', 'b'], 45, 2, 20).meta).toEqual({
      page: 2,
      limit: 20,
      total: 45,
      totalPages: 3,
      hasNextPage: true,
      hasPreviousPage: true,
    });
  });
});
